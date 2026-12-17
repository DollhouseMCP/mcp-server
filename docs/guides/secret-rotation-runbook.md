# Secret Rotation Runbook

Procedures for rotating each secret a DollhouseMCP production deployment depends on. Each section covers what the secret protects, when to rotate, the rotation procedure, the invalidation impact (what stops working immediately, what limps along), multi-replica coordination, and recovery if you make a mistake.

**Cadence baseline:** rotate every secret annually OR immediately after any suspected compromise. Some rotations are zero-downtime; some kick every active session. Read the impact column before flipping anything in production.

---

## Contents

- [The secrets](#the-secrets)
- [Cookie signing secret](#cookie-signing-secret)
- [Invite token secret](#invite-token-secret)
- [JWKS signing key](#jwks-signing-key)
- [GitHub OAuth client secret](#github-oauth-client-secret)
- [Postgres passwords](#postgres-passwords)
- [Console token (web console)](#console-token-web-console)
- [Master encryption key (storage-level encryption)](#master-encryption-key-storage-level-encryption)
- [Generic rotation principles](#generic-rotation-principles)

---

## The secrets

| Secret | Env var | Default behavior | Compromise impact |
|---|---|---|---|
| Cookie signing | `DOLLHOUSE_COOKIE_SIGNING_SECRET` | Generated in the signing-key store by default | Anyone with it can forge an authenticated `/interaction` session cookie |
| Invite token | `DOLLHOUSE_INVITE_TOKEN_SECRET` | Signing-key store by default (CLI uses a separate file) | Anyone with it can forge an invite or magic-link redemption |
| JWKS signing key | Stored in `auth_signing_keys` table (DB) or `$DH_STATE/auth/signing-keys.json` (filesystem) | Auto-generated on first run | Anyone with it can mint valid access tokens for any subject |
| GitHub OAuth secret | `DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET` | None (mandatory for `github` method) | Allows impersonation of your OAuth app on GitHub |
| Postgres app password | embedded in `DOLLHOUSE_DATABASE_URL` | None | Full read/write on user data (constrained by RLS) |
| Postgres admin password | embedded in `DOLLHOUSE_DATABASE_ADMIN_URL` | None | Full superuser DB access |
| Console token | Stored in `~/.dollhouse/run/console-token.auth.json` | Auto-generated on first run | Full web-console operator access |
| Master encryption key | `DOLLHOUSE_ENCRYPTION_SECRET` / `DOLLHOUSE_MASTER_ENCRYPTION_KEY` | None | Decrypts encrypted columns (user OAuth tokens) — only relevant if encryption is enabled |

---

## Cookie signing secret

**Env var:** `DOLLHOUSE_COOKIE_SIGNING_SECRET`
**Format:** 64+ hex characters (256 bits). Generate via `openssl rand -hex 32`.
**Where used:** Signing `/interaction` session cookies during the OAuth consent flow. Also serves as the HMAC salt for IP/UA hashes when the `refreshRotationCheckIpUa: true` rotation-grace gate is enabled.

### When to rotate

- Annually as baseline
- Immediately on suspected compromise (e.g., a config dump leaked)
- Before allowing any new admin operator access if the secret has been on a shared host that's about to lose trust

### Rotation procedure (single replica)

For a generated cookie secret, follow the [generation change steps](#embedded-signing-key-exposure) with the same storage. If the key store leaked, complete every containment step there.

For an environment-supplied secret, stop the filesystem server first. The configured value takes precedence and must be replaced explicitly.

1. Generate the new value:
   ```bash
   openssl rand -hex 32
   ```
2. Update `.env.production` (or your secret store) and increment
   `DOLLHOUSE_AUTH_GENERATION` by one. The generation is monotonic and must be
   identical on every replica; do not decrement it during rollback.
3. Restart the server:
   ```bash
   docker compose up -d dollhousemcp   # Path A
   # or
   sudo systemctl restart dollhousemcp # Path B
   ```
4. Verify the server restarts cleanly and emits one
   `auth.mode_switch_invalidation` audit event. The coordinated transition
   clears OAuth state and rotates the JWKS, so the active `kid` should change.
   If startup fails with a length error, the secret didn't decode to ≥32 bytes
   — regenerate with `openssl rand -hex 32`.

### Multi-replica coordination

All replicas must use the **same** secret and generation. Drain or stop every old-generation replica before starting replicas with the new generation; do not perform this as an ordinary rolling restart. The first new replica holds a PostgreSQL advisory lock while it clears OAuth state and rotates shared keys, and later replicas observe the completed transition. An old-generation replica left serving could retain stale in-memory keys and issue unusable state after the shared transition.

### Invalidation impact

- **Active `/interaction` sessions:** invalidated. A user mid-OAuth must restart the flow.
- **Issued access and refresh tokens:** invalidated by the coordinated OAuth-state clear and JWKS rotation.
- **Active MCP sessions:** must reconnect and authenticate again.

### Recovery

If you set a bad value (e.g., the wrong length) and the server refuses before a transition starts, restore the prior secret and generation and restart. After the new generation has been persisted, do not decrement it: keep that generation (or increase it) and correct the secret. Existing sessions cannot be recovered after a completed global invalidation; users authenticate again.

---

## Invite token secret

**Env var:** `DOLLHOUSE_INVITE_TOKEN_SECRET`
**Format:** Hex-encoded, decodes to at least 16 bytes. Generate via `openssl rand -hex 32` (gives 32 bytes).
**Where used:** Signing invite tokens (`local-password` invites) and magic-link tokens.

### When to rotate

- Annually as baseline
- Immediately on suspected compromise
- If invite tokens have been emailed through an untrusted relay and you suspect logging

### Rotation procedure

1. Generate:
   ```bash
   openssl rand -hex 32
   ```
2. Stop all issuers and set the same new `DOLLHOUSE_INVITE_TOKEN_SECRET` on every server and in `dollhouse-create-user`. Keep it set. Without it, the server can reuse its stored secret and the CLI can fall back to a separate `$DH_RUN/invite-secret.bin`.
3. Restart with the new environment. Rotating only this secret requires no generation change.

### Invalidation impact

- **Unredeemed invite tokens:** rejected once every server uses the new secret.
- **Unredeemed magic-link emails:** invalidated. Anyone with a magic link in their inbox needs a fresh one.
- **Existing accounts:** unaffected. Already-redeemed invites have done their job.
- **Active sessions:** unaffected.

### Multi-replica coordination

Pause invite issuance until every replica uses the replacement. For a leaked key store, follow [embedded signing key exposure](#embedded-signing-key-exposure).

### Recovery

If you rotate before users have redeemed outstanding invites, you must reissue each invite via `dollhouse-create-user` or the equivalent CLI. Magic-link recipients just request a new one.

---

## JWKS signing key

The embedded authorization server signs tokens with a private key and publishes public keys at `/jwks`. With `DOLLHOUSE_AUTH_STORAGE_BACKEND=postgres`, the keys live in `auth_signing_keys`. Filesystem storage uses `$DH_STATE/auth/signing-keys.json`. See [state and run directories](./auth-server-setup.md#storage-backend-filesystem-vs-postgres).

Filesystem deployments use the generation procedure below for any signing-key rotation. Leave the key file intact.

### Embedded signing key exposure

A generation increase replaces the signing key and clears embedded OAuth sessions, grants and refresh tokens. It leaves invite secrets, configured cookie secrets and v1 console browser sessions in place. The console's **Rotate** action alone keeps the old key valid.

1. Restrict access to trusted responders. Record the public key IDs (`kid`) at `/jwks`, stop all issuers and secure the deployment. Preserve the same auth storage, including `$DH_STATE/auth/kv/` on disk. Without the saved mode record the first start only establishes a baseline.
2. **Before restarting**, if the key file, table or backup may have leaked, set a new `DOLLHOUSE_INVITE_TOKEN_SECRET` on every issuer and in `dollhouse-create-user`. Replace any configured `DOLLHOUSE_COOKIE_SIGNING_SECRET` independently. Use a separate `openssl rand -hex 32` value for each and keep the overrides set. A server-generated cookie secret rotates automatically.
3. Increase `DOLLHOUSE_AUTH_GENERATION` by one (default `0`) everywhere. Keep issuer and sign-in methods unchanged. Start one instance privately. Request `/jwks` and verify a new ID with no old IDs. Confirm a new `auth.mode_switch_invalidation` event for `generation-increase` in `auth_identity_events` or `$DH_STATE/auth/audit.jsonl`. Start remaining Postgres replicas privately and verify the same new ID on each.
4. Privately verify that an administrator can sign in and, where available, step up. If the key store, accounts or a backup leaked, replace that administrator's local password first, then treat every other local password as exposed. The key store can hold the invite secret, which lets someone replace passwords or add accounts. To replace a password, run `dollhouse-create-user` with the existing username and an email you have confirmed with the owner, and give the owner the invite privately. Check any email allowlist first because a denial uses up the invite.
5. Keep access restricted until every local password is replaced or sign-in is blocked. Check `$DH_STATE/auth/accounts.json` or Postgres `auth_accounts` (v1 console **Users**, including **Identity triage** for unlinked accounts). For unknown or unreachable owners, redeem the invite yourself with a random password and discard it. Also disable the account where available. Use the account's stored email for that invite. If an allowlist refuses it, sign-in is refused too, so keep that email off the list.
6. If you use the v1 console, select **Users → Account lifecycle → Revoke all credentials** for each account, yours last. Confirm old sessions fail and you can sign in and step up again before reopening. Reissue pending invites and magic links.

### Routine rotation with Postgres

Use this only when the old key is still trusted. Plan a short interruption for token issuance. Use the v1 web console connected to the same Postgres signing-key store, with `console:admin:security` and a fresh admin step-up.

1. Drain public traffic. In **Security → Signing keys**, find `jwks`, record the active ID and select **Rotate** once. Keep the authorization generation unchanged. The old key becomes inactive and can still verify tokens.
2. Restart every issuer. An instance still holding the previous key returns HTTP 503 from `/token` even though `/jwks` already lists the new key. Confirm the new active ID in the console, both IDs at `/jwks` and successful token issuance before restoring traffic.
3. Wait at least **one hour after the last old issuer restarts** for existing access tokens to expire. Select **Retire** for the old ID. Verify a retirement timestamp and confirm the ID disappears from `/jwks`.
4. **Delete** is optional and permanent. Normally wait 24 hours after retirement. Cleanup can remove any inactive key whose stored rotation time is over 30 days old, even without retirement. Postgres resets that time on retirement.

**If Retire is hidden:** After 24 hours the console may label a key retired without a retirement timestamp. “Verifies until” does not control verification. If the timestamp is missing, use the authenticated same-origin console client to send `POST /api/v1/admin/security/signing-keys/jwks/{kid}/retire` with JSON `{}`. Use a fresh security-admin step-up (within 60 seconds), the `dh_session` and `dh_csrf` cookies, matching console `Origin`, `X-Console-Request: 1`, `X-CSRF-Token` matching the CSRF cookie and a new UUID as `Idempotency-Key`.

### Invalidation impact

Routine rotation, retirement and deletion preserve OAuth sessions, grants and refresh tokens. Retirement immediately stops the server accepting tokens signed by that key. Independent verifiers may still cache public keys.

### Multi-replica coordination

Use one filesystem server. Postgres replicas share the key store. A database lock serializes the generation change so later replicas see the completed transition. Keep older instances offline and use the same generation and configured secrets everywhere.

### Recovery

Keep the higher generation on rollback. Correct the configuration and restart against the same storage. If routine rotation succeeded but token issuance fails, check the active ID and restart stale issuers before trying another rotation. Never reactivate a compromised key. Cleared OAuth sessions cannot be restored by rolling back.

---

## GitHub OAuth client secret

**Env var:** `DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET`
**Storage:** Generated by GitHub when you create the OAuth app.
**Where used:** Exchanging GitHub OAuth authorization codes for access tokens during user sign-in.

### When to rotate

- Annually as baseline
- Immediately on suspected leak (anyone with this can impersonate your OAuth app)
- After any operator with access to the env file or secret store leaves the project

### Rotation procedure

1. Go to [github.com/settings/developers](https://github.com/settings/developers) → your DollhouseMCP OAuth app.
2. Click **Generate a new client secret**. GitHub allows two secrets to coexist for ~7 days — both are valid during the transition.
3. Note the new secret value. **Don't delete the old one yet.**
4. Update `.env.production` with the new secret.
5. Restart the server:
   ```bash
   docker compose up -d dollhousemcp
   ```
6. Verify a sign-in flow works end-to-end.
7. After confirming the new secret is in use, return to the GitHub OAuth app settings and delete the old secret.

### Invalidation impact

- **In-flight OAuth code exchanges:** if a user is mid-flow and presents a code that was issued under the old secret while the server is using the new one, GitHub will accept either secret during the overlap window. After deleting the old secret, in-flight codes succeed if the server has the matching secret.
- **Issued JWTs:** unaffected. The GitHub secret is only used during the GitHub→AS code exchange; once a user has a JWT from your AS, this secret isn't checked again.
- **Active MCP sessions:** unaffected.

### Multi-replica coordination

All replicas must use the same value. Roll one at a time during the GitHub-overlap window (7 days is plenty).

### Recovery

If you set the wrong value, sign-in fails with a clear error from GitHub. Revert `.env.production` and restart. The old secret remains valid on GitHub's side until you delete it from the app config.

---

## Postgres passwords

**Env vars:** `DOLLHOUSE_DATABASE_URL` (app role), `DOLLHOUSE_DATABASE_ADMIN_URL` (admin role).
**Storage:** Inside the connection URLs in your env file.
**Where used:** Server-to-Postgres authentication.

### When to rotate

- Annually as baseline
- Immediately on suspected compromise of either the env file or the DB host
- Mandatory if `NODE_ENV=production` and the password is still `dollhouse` or `dollhouse_app` — the server refuses to start with the development defaults

### Rotation procedure (app role)

1. Generate a new password:
   ```bash
   openssl rand -hex 24
   ```
2. Change it in Postgres:
   ```bash
   docker compose exec postgres psql -U dollhouse -d dollhousemcp <<SQL
   ALTER ROLE dollhouse_app WITH PASSWORD 'new-password-here';
   SQL
   ```
3. Update `DOLLHOUSE_DATABASE_URL` in `.env.production` with the new password (URL-encode special characters).
4. Restart the server. Existing pooled connections drop; new connections use the new password. There's a ~1-2 second window where in-flight queries may fail with a connection error and retry.

### Rotation procedure (admin role)

Same procedure but for the `dollhouse` superuser. Note that the admin role is only used during startup (bootstrap, migrations) — runtime never holds the superuser credential. Rotation is essentially zero-impact on running traffic; the next migration or restart uses the new password.

### Invalidation impact

- **In-flight queries:** brief failure during the connection-pool refresh. Retry succeeds.
- **Active MCP sessions:** unaffected after the connection pool reconnects.
- **Backups:** if your backup script uses `pg_dump -h host -U dollhouse` and stores a password in `.pgpass` or env, update that too. Test the backup after rotation.

### Multi-replica coordination

All replicas use the same DB password (or, more cleanly, a per-replica password if you operate that way). Update the secret store, roll one at a time. The brief connection-failure window per replica is tolerable.

### Recovery

If you set the wrong password in the env file, the server fails to start with a Postgres auth error. Revert the env file and restart. If you set the wrong password in Postgres (e.g., a typo in the ALTER ROLE), connect as superuser and re-ALTER.

---

## Console token (web console)

**Storage:** `~/.dollhouse/run/console-token.auth.json` (mode 0600).
**Where used:** Bearer token for `:41715/api/*` endpoints — the web management console.

In HTTP mode, the management console on port `41715` starts only when `DOLLHOUSE_HTTP_WEB_CONSOLE` is on and sign-in is disabled or single-user (the `local` provider, or the embedded provider with only `trivial-consent`). With enabled multi-user sign-in or the setting off, it does not start and `open_portfolio_browser` returns an error. The `/ui` web console is a separate console, served only where it is enabled for the deployment. The following rotation procedure applies when that management console is running.

The console token has a first-class rotation flow built into the server, including TOTP confirmation and a 15-second grace window for in-flight requests. See [Console Authentication → Token rotation](./console-auth.md#token-rotation) for the complete procedure.

**Summary:**

```bash
# Via the CLI
dollhouse-console-token rotate --code <6-digit TOTP>

# Or via the HTTP endpoint
curl -s -H "Authorization: Bearer $TOKEN" \
     -X POST http://localhost:41715/api/console/token/rotate \
     -H 'Content-Type: application/json' \
     -d '{"confirmationCode":"<6-digit TOTP>"}'
```

After rotation:
- The old token is accepted for 15 more seconds (grace window for in-flight requests).
- Browser tabs with the old token cached automatically refresh to the new value.
- Followers / external scripts must re-read the token file.

### When to rotate

- After enabling TOTP (rotate to bake in TOTP confirmation as a precondition for future rotations)
- Immediately on suspected leak
- Periodically as good hygiene (no fixed cadence — the token never reaches the public internet, so the threat surface is bounded to local processes)

### Recovery

If you lose access (TOTP device gone, no backup codes left), delete the token file and restart the server. The leader regenerates a fresh token on next startup. You'll need to re-enroll TOTP.

---

## Master encryption key (storage-level encryption)

**Env vars:** `DOLLHOUSE_ENCRYPTION_SECRET` + `DOLLHOUSE_ENCRYPTION_SALT` (memory pattern encryption); `DOLLHOUSE_MASTER_ENCRYPTION_KEY` is referenced in some planning materials as the envelope key for encrypted columns (notably user OAuth tokens stored in `auth_accounts`).
**Where used:** Encrypting sensitive columns and memory patterns at rest.

> **Status note.** As of this writing, storage-level envelope encryption with a master key is a partial feature. The memory-pattern encryption (`DOLLHOUSE_ENCRYPTION_SECRET`/`SALT`) is in place; the column-level envelope is not universally applied across `auth_accounts.access_token` and similar columns. If your deployment requires column-level encryption at rest, confirm coverage by inspecting `EncryptionService` in the codebase before assuming rotation procedures apply.

### When to rotate

- Annually as baseline
- Immediately on suspected leak of the key
- After any operator with access to the env file leaves

### Rotation procedure (memory pattern encryption)

Rotating `DOLLHOUSE_ENCRYPTION_SECRET` is **destructive to encrypted patterns** — the previous secret is required to decrypt previously-stored data. To rotate without losing data:

1. Backup the database (`pg_dump`).
2. Export all encrypted patterns to plaintext via the running server (`npm run db:export` covers element content).
3. Change `DOLLHOUSE_ENCRYPTION_SECRET` in `.env.production`.
4. Re-import the plaintext content — the server re-encrypts on insert with the new key.
5. Restart.

For column-level envelope encryption (if applicable in your deployment), the procedure depends on the specific column. Consult the codebase or open an issue if you're unsure.

### Invalidation impact

- **Existing encrypted data:** unreadable with the new key. Re-encrypt via export-then-import.
- **Active sessions:** unaffected if the encryption is only for stored data, not for session validation.

### Recovery

If you rotate without re-encrypting, the data is unrecoverable from the new key alone — restore from a backup taken with the previous key, decrypt, then re-encrypt under the new key.

---

## Generic rotation principles

### Test before rotating in production

Every rotation procedure here should be exercised at least once on a staging deploy before you run it in production. The "what gets invalidated" matters in practice — you'd rather discover it on a staging server than learn about it at 2am.

### Coordinate calendar reminders

The biggest risk to secrets isn't a sophisticated attacker — it's letting them age until nobody on the team remembers what they protect. Schedule a calendar event for every annual rotation. If a deploy outlives its first year without rotation, the dev who set it up may have moved on. Keep the runbook fresh by exercising it.

### Multi-replica means same secret across replicas

Follow the procedure for the [cookie](#cookie-signing-secret), [invite](#invite-token-secret), [GitHub OAuth](#github-oauth-client-secret) or [signing](#jwks-signing-key) secret. Never use a rolling restart for a generation change or suspected leak.

### Backups must be encrypted separately

The biggest "compromise of secrets" scenario is "the daily backup tarball got mailed to the wrong S3 bucket." If your DB backup contains the encrypted columns AND your `.env.production` is in the same bucket, both go together. Two backups, two destinations, two encryption keys.

### Never commit `.env.production`

Use `.gitignore`. Use `git secrets` or `pre-commit` hooks if you've ever had a near-miss. Once a secret is in git history, treat it as compromised even if you force-push it out — assume it was indexed.

### After a confirmed compromise

Restrict access and secure the affected systems. Replace every exposed secret using its own procedure. For an embedded signing key, key store or backup, follow [embedded signing key exposure](#embedded-signing-key-exposure) before reopening. This covers embedded OAuth and the console sessions you explicitly revoke. Review other credentials separately.

Review `auth_identity_events` (Postgres) or `$DH_STATE/auth/audit.jsonl` (filesystem) for unusual activity during the exposure. Notify affected users about required sign-in or credential changes.

---

## Related

- [Production Hosting Runbook](./production-hosting-runbook.md) — the end-to-end deploy this runbook supports
- [Auth Server Setup](./auth-server-setup.md) — auth model, storage backends, methods
- [Console Authentication](./console-auth.md) — full console-token rotation flow with TOTP
- [Disaster Recovery Runbook](../../../docs/SECTION-8.1-DR-RUNBOOK.md) — filesystem-only DR procedures (Postgres DR is a planned follow-up)
