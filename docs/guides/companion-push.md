# Companion v1 API and push delivery

The mobile app registers devices, reviews Gatekeeper requests, manages integration credentials and reads recent alerts. A self-hosted producer needs only a scoped ingest credential and the event endpoint. The server sends notifications directly to Apple Push Notification service (APNs).

## Server setup

Enable the hosted Companion API with `DOLLHOUSE_COMPANION_API_ENABLED=true`. Apply PostgreSQL migrations through 0082 before upgrading the server. Migration 0082 allows `dollhouse` on encrypted replies without rewriting existing tokens or replies. Existing registrations start without a push encryption key. Configure both application and system database roles for the hosted API. Configure `DOLLHOUSE_DB_SECRET_KEK` and `DOLLHOUSE_DB_SECRET_KEK_ID` before registration. Registration fails closed if the server cannot encrypt device credentials. Keep the previous wrapping key in `DOLLHOUSE_DB_SECRET_KEKS_RETIRED` until affected devices have registered again.

## Sending alerts

Set `DOLLHOUSE_APNS_TEAM_ID`, `DOLLHOUSE_APNS_KEY_ID`, and `DOLLHOUSE_APNS_BUNDLE_ID`. Set `DOLLHOUSE_APNS_ENVIRONMENT` to `sandbox` or `production`. Delivery selects active devices in that environment and uses each registered bundle as the topic.

Provide exactly one signing key source. Use `DOLLHOUSE_APNS_PRIVATE_KEY_FILE` for a mounted PKCS#8 P-256 key or `DOLLHOUSE_APNS_PRIVATE_KEY` for inline PEM. The dispatcher reads the key on signing and reuses its provider JWT for up to 45 minutes. Restart after rotating credentials to invalidate the cache immediately. Missing push configuration disables delivery while leaving registration available.

Server code can call `companionPush.dispatch(userId, alert)` on the web console composition. The result counts alerts accepted by APNs. Set `timeSensitive` for approval requests. Optional `expiration` uses Unix seconds and `collapseId` groups alerts.

## Mobile authentication

Use HTTPS. Plain HTTP is available for development only when both host and client are loopback. Use the native authorization code flow with PKCE, client ID `dollhouse-companion` and scope `companion:mobile`. The default callback is `com.dollhousemcp.companion:/oauth/callback` and can be changed with `DOLLHOUSE_COMPANION_REDIRECT_URI`.

Send the mobile access token in `Authorization: Bearer <access-token>` on every route under `/api/v1/companion` except producer routes under `/events/`. Console cookies do not grant mobile access. A missing or invalid bearer returns 401. Missing mobile consent or an unavailable account returns 403. Mobile routes share a limit of 60 requests per minute per user. Send uncompressed `application/json` for request bodies and omit unknown fields.

`GET /api/v1/companion/me` returns `user_id`, `scope`, `client_id` and `companion_api_version` (`v1`). Use it to verify the grant before registering a device.

## Device API

- `POST /api/v1/companion/devices` accepts up to 4 KiB with `apns_token` (64–200 hexadecimal characters), `apns_environment`, `bundle_id` (reverse DNS, up to 255 characters), and optional `device_label` (128 characters) and `app_version` (64 characters). Save the returned `device_id` for sign-out. Registering again refreshes the same record and clears any revocation.
- `GET /api/v1/companion/devices` returns active device metadata under `devices`.
- `DELETE /api/v1/companion/devices/:device_id` revokes an active device for the current account. Sign out after this request completes. Unknown, inactive and other accounts’ device IDs all return HTTP 404.

### Push encryption keys

Include the optional `push_encryption_key` object in device registration. It has exactly three fields.

| Field | Value |
| --- | --- |
| `alg` | `x25519-hkdf-sha256-aes256gcm-v1` |
| `key_id` | 1–64 ASCII letters, digits or `._-`. Use a fresh ID for each rotation. |
| `public_key` | Raw 32-byte X25519 public key as 43 unpadded base64url characters. All-zero keys are rejected. |

Keep the private key on the device, accessible to the app and its notification service extension. This key is independent of the P-256 signing credential. Registering the same account, bundle and APNs token replaces the whole push key when supplied. Omit the field to preserve it. Revocation clears both keys. The mobile device list includes `push_encryption_key` only when enrolled.

## Signed login challenges

Apply migration 0076 and configure an HTTPS public base URL. To enroll or rotate a key, include both `device_signing_key_id` (8–128 ASCII letters, digits or `._-`) and `device_signing_public_key` in device registration. Send only the public P-256 JWK fields `kty`, `crv`, `x` and `y`. Omit both fields to refresh an active registration without changing its key. Revocation clears the key.

### Location and retention

`approximate_location` defaults to `Unknown`. Enable `DOLLHOUSE_COMPANION_TRUST_CF_IPCOUNTRY=true` only when every trusted ingress strips client-supplied `CF-IPCountry` values and sets the header from a trusted source. Restrict `DOLLHOUSE_TRUSTED_PROXIES` to those peers. Both QR and push check the immediate socket peer against Express proxy trust. Only a two-letter ASCII country code is stored, in uppercase. Missing, malformed and unknown codes (`XX`, `T1`) fall back to `Unknown`. Never forward an IP address or use location as an authentication factor.

The hosted console cleanup task runs hourly by default. It removes up to ten batches of 500 challenges per run, oldest first, once expiry is more than an hour in the past. This grace period supports retries and status checks. It never extends approval validity. Cleanup includes anonymous QR rows and all decision states, skips locked rows and resumes on the next run.

Account deletion uses the system database through `PostgresConsoleAccountAdminStore` or `PostgresAccountAdminMutationTransactionRunner`. Both enter `withSystemContext`, which verifies `SUPERUSER` or `BYPASSRLS` before clearing the tenant setting. Hard deletion cascades to owned challenges and devices. When the user row is retained as a tombstone, `purgeUserScopedData` deletes both by user ID in that same transaction. Anonymous QR rows expire through scheduled cleanup.

### Hosted console login

Enable the Companion API on the HTTPS web console with the embedded authorization server. Replicas must share the console HMAC key, authorization storage, cookie signing keys and PostgreSQL rate limits.

1. Open `/api/v1/auth/login` and choose **Scan with Companion**. Scan the displayed QR code and approve on the enrolled device.
2. Select **Continue** in the original browser. The server derives the poll secret from the signed interaction's ID, challenge ID and origin. It checks the approving mobile subject against the active owner and consumes the approval once.
3. If Push MFA is required, approve the separate number match on the enrolled device and select **Continue**.
4. Review the account and approve client consent. The normal console callback verifies the login transaction, OAuth state and PKCE, then issues the secure session and CSRF cookies. Administrative step-up and reauthentication keep their existing proof requirements.

The sign-in forms use single-use CSRF tokens. The browser never supplies an account ID or the expected number. If the challenge expires or is denied, restart sign-in.

### Standalone QR clients

1. Call `POST /api/v1/auth/qr-login/challenges`. Render only `qr_url`. Keep `poll_token` private to the initiating transaction and out of URLs, logs and QR images.
2. Poll `GET /api/v1/auth/qr-login/challenges/:id/status` with `X-QR-Poll-Token`. Approval transitions to `consumed` once and returns the authorized `user_id` to that caller. Reuse returns 409. A denied or expired challenge cannot be exchanged.
3. Standalone polls cannot issue console cookies. Start a hosted console login to establish a browser session.

### Push MFA

To require a number match for users with active signing keys, configure APNs and set `DOLLHOUSE_RATE_LIMIT_BACKEND=postgres` and `DOLLHOUSE_COMPANION_PUSH_MFA_ENABLED=true`. This option defaults to off. When enabled, the embedded authorization server requires Push MFA before client consent, including after hosted QR sign-in. Unsupported `acr_values` requests fail with `invalid_request`. Administrative step-up continues to require its own TOTP proof.

Choose the number shown in the browser on the enrolled device, then select **Continue**. Each approval is bound to the original interaction and can be consumed once. Users with an enrolled authenticator can enter a TOTP or recovery code if push is unavailable. A reported denial ends that sign-in. Neither method grants administrative elevation.

Each user can request three pushes per rolling minute and ten per rolling hour by default. Set `DOLLHOUSE_COMPANION_PUSH_MFA_PER_HOUR` to an integer from 1 to 60 to tune the hourly limit. Both limits share one reservation in the rate-limit store. Throttled requests create no row and send no push. Delivery failures still count.

### Mobile decision

For a scanned QR URL or an `AUTH_MFA_CHALLENGE` push, fetch `GET /api/v1/companion/auth-challenges/:id` with the mobile grant. Verify the origin and show the requester and expiry. Both flows expire after 90 seconds. For push approval, ask the user to choose from `number_choices`.

POST to the same path with `/approve` or `/deny` appended. Send a fresh `Idempotency-Key` per decision and reuse it on retry. Include `device_id`, `key_id`, `confirmation_method` (`biometric` or `passcode`) and `signature`. Only push approval includes `number_choice`. Denials can include `report_unrecognized`.

If the device signs an incorrect number, the server marks the push challenge as `denied`. On HTTP 400 `invalid_number_choice`, dismiss the prompt. Further decisions return HTTP 409 `already_resolved`. Mobile GET continues to show `approved` after the initiating transaction consumes an approval.

Sign the UTF-8 string formed by joining these six values with LF using ES256. Use `dollhouse-auth-v1`, the challenge ID, origin, action (`approve` or `deny`), exact `expires_at` and the selected two-digit string. Use an empty sixth value when no number applies. Encode the raw 64-byte IEEE P1363 signature as unpadded base64url.

## Gatekeeper approvals

Approval responses can include [structured host context](host-context-and-stalls.md#shared-context). Fetch it from the authenticated API. Approval pushes never include this object.

With the [AI Supervision Gateway](supervision-gateway.md) linked, the same queue includes holds from that account's gateway tenant. Use the returned identifiers unchanged. The `source` field distinguishes `mcp_aql` and `supervision_gateway`. Gateway approvals are single-use and accept only the `once` scope. A stale decision returns HTTP 409 with `confirmation_not_pending`. Refresh the queue after a conflict. A `gateway_unavailable` flag on the list means the response contains only local approvals.

| Request | Result |
| --- | --- |
| `GET /api/v1/companion/approvals?status=pending&limit=50` | Pending requests across the user's active sessions, newest first, under `approvals`. Only `pending` is supported. The limit defaults to 50 and accepts 1–100. |
| `GET /api/v1/companion/sessions/:s/approvals/:a` | One approval with tool, risk, redacted input information, status, allowed scopes and expiration. |
| `POST /api/v1/companion/sessions/:s/approvals/:a/approve` | Approve with optional `scope` and `confirmation_method`. |
| `POST /api/v1/companion/sessions/:s/approvals/:a/deny` | Deny with an empty body or `{}`. |

Use the returned `session_id` for `:s` and `approval_id` for `:a`. Fetch the detail before presenting a decision. Both POSTs require an `Idempotency-Key` of 1–128 ASCII letters, digits or `._~-`. Generate a fresh key per decision and reuse it for retries of that same action. A successful decision or matching replay returns 200 with the approval. A conflicting or no-longer-pending decision returns 409. Missing or inaccessible approvals return 404.

Decision bodies are limited to 1 KiB. Approval scope defaults to `once`. Select only from `allowed_scopes` (`once`, `session`, `input_session`). The optional confirmation method records `biometric` or `passcode`. For example, send `{"scope":"once","confirmation_method":"biometric"}`.

### GATEKEEPER_APPROVAL notification

The alert uses the request ID for collapse and expires with the request. Tool input stays out of the push.

```json
{
  "aps": {
    "alert": { "title": "Approval Required", "body": "Bash (high risk)" },
    "category": "GATEKEEPER_APPROVAL",
    "interruption-level": "time-sensitive"
  },
  "approval_id": "request-42",
  "session_id": "session-7",
  "tool_name": "Bash",
  "risk_level": "high",
  "expires_at": "2026-12-19T17:05:00.000Z"
}
```

## Test encrypted notifications

With APNs configured, sign in to the Web Console and open **Integrations → Companion → Send Test Encrypted Notification**. Use a browser with Web Crypto X25519 support and a Companion build that recognizes `dollhouse` for decryption. Check the device for the decrypted message. The acceptance count only confirms that APNs accepted the requests.

The browser encrypts a fixed test message separately for each enrolled device in the configured APNs environment. It never requests an ingest token. The server forwards ciphertext through the normal encrypted alert feed and APNs dispatcher. There is no plaintext fallback.

- `GET /api/v1/me/companion/push-keys` returns the signed-in user's active `push_keys` in the discovery format below. The limit is 60 requests per user per minute.
- `POST /api/v1/me/companion/test-notification` requires the same Console session, same-origin CSRF protection and a UUID `Idempotency-Key`. Send only `encrypted_payloads` for 1–20 devices. The server sets the event ID and source. A 200 response contains `alert_id`, `source: "dollhouse"` and `apns_accepted`. A count of zero means the alert was recorded but APNs accepted no pushes. If no recipient still matches, the server returns 409 `push_key_unavailable` without creating an alert. The limit is three attempts per rolling minute and ten per rolling hour per owner.

## Scoped integration credentials

For a server bridge, sign in on the workstation and open **Integrations → Companion**. Choose a label, the narrowest source scope the bridge needs and an expiration. Select **Mint token** and save the one-time value in your secret manager. **Copy environment variable** copies a `DOLLHOUSE_COMPANION_INGEST_TOKEN` assignment. Dismissing the card or leaving the panel clears it. You can also use [the hooks CLI](../../packages/hooks/README.md#companion-token).

The panel and CLI use the signed-in user's `/api/v1/me/companion/ingest-tokens` routes. The console lists active, expired and revoked tokens with their last use. For rotation, switch the bridge to a new token, check its last use, then revoke the old token.

### Mobile API

1. Call `POST /api/v1/companion/ingest-tokens` with the mobile grant. For a Zulip watcher, send `{"label":"Team mentions","source_scope":"zulip","expires_in_days":30}` (1 KiB maximum). Labels are trimmed, NFC-normalized and 1–128 characters long. Choose `zulip`, `agent`, `webhook`, `dollhouse` or `generic`. Expiration is an integer from 1 to 365 days, default 30.
2. Save the `token` from the 201 response directly in the producer's secret store. It is shown once. Only a SHA-256 digest is stored. The response also includes `token_id`, `label`, `source_scope`, `created_at` and `expires_at`.
3. Use `GET /api/v1/companion/ingest-tokens` to read those metadata fields plus `last_used_at` under `tokens`. Unrevoked entries include expired credentials. Rotate by minting a replacement and switching the producer before revoking the old credential.
4. Call `DELETE /api/v1/companion/ingest-tokens/:token_id` with the UUID to revoke immediately. Success returns 200 with `revoked: true` and `token_id`. Unknown, foreign and already revoked IDs return the same 404.

## Send an integration event

Call `POST /api/v1/companion/events/ingest` with `Authorization: Bearer <ingest-token>` and `Content-Type: application/json`. Keep credentials out of URLs and logs. Send only text suitable for the lock screen.

```json
{
  "source": "zulip",
  "event_id": "zulip:mention:42",
  "title": "New mention",
  "subtitle": "Team",
  "body": "You were mentioned in releases.",
  "thread_id": "releases",
  "deep_link_url": "https://example.org/messages/42"
}
```

- Required fields are `source`, `event_id`, `title` (1–120 characters) and `body` (1–500). Use a stable, account-wide event ID of 1–128 ASCII letters, digits or `._:~-`. Prefix IDs by producer to avoid collisions.
- Use `dollhouse` for core Dollhouse system and verification alerts. Each dedicated credential can submit only its own source. For example, using a `zulip` token for a `dollhouse` event or the reverse returns 403 `source_scope_mismatch`. A `generic` credential continues to accept every source, including `dollhouse`. The source label alone cannot establish sender identity.
- Optional fields are `subtitle` (up to 120 characters), `thread_id` (up to 128), `deep_link_url` and `category` (only `INTEGRATION_ALERT`, the default). Display text and thread IDs are trimmed, NFC-normalized and must be nonempty without control or bidirectional formatting characters. Links require HTTPS, a valid ASCII host, no user information and a port from 1 to 65535 if present.
- A 200 response contains `accepted: true`, `alert_id` and `deduplicated`. A retry with the same user, source and event ID within 15 minutes returns the original ID with `deduplicated: true` and skips dispatch. Both formats share this retry window. Acceptance does not guarantee APNs delivery.
- Invalid events return 400, invalid or expired credentials return 401 and source mismatches return 403. A request over 8 KiB or an encoded notification over 4096 bytes returns 413. Unsupported media types or compression return 415. All producers for one user share 60 requests per minute, separate from mobile traffic. On 429, wait for `Retry-After` seconds before retrying.

### INTEGRATION_ALERT notification

With optional [structured context](host-context-and-stalls.md#companion-delivery), the server sends only a generic “Dollhouse” / “New alert” notification with `alert_id`, `source` and `created_at`. The alert UUID is the collapse ID. The authenticated recent feed includes redacted context even when body retention is disabled. For encrypted events, place context only inside the ciphertext.

Without context, the first 64 characters of `event_id` form the APNs collapse ID. The server includes both link keys when a link is present.

```json
{
  "aps": {
    "category": "INTEGRATION_ALERT",
    "alert": { "title": "New mention", "subtitle": "Team", "body": "You were mentioned in releases." }
  },
  "alert_id": "58c55b1b-1307-44d1-8a15-f8486321ec4f",
  "source": "zulip",
  "title": "New mention",
  "subtitle": "Team",
  "body": "You were mentioned in releases.",
  "thread_id": "releases",
  "url": "https://example.org/messages/42",
  "deep_link_url": "https://example.org/messages/42",
  "created_at": "2026-12-19T17:00:00.000Z"
}
```

## Send an encrypted integration event

1. Call `GET /api/v1/companion/events/push-keys` with the same ingest bearer as event submission. No JSON header is required. Both routes share the 60-per-minute producer limit and return `Cache-Control: no-store`. An unavailable store returns 503.
2. Read `push_keys`, an array of `{ device_id, key_id, alg, public_key }` for the credential owner's active, enrolled devices. An empty array means there are no eligible keys. Keep display text, thread identifiers and links inside the encrypted content. Use an opaque event ID.
3. Encrypt separately for each intended device. POST to the existing ingest endpoint with only `source`, `event_id`, optional `category` (defaults to `INTEGRATION_ALERT`) and `encrypted_payloads`. The source and event ID rules above still apply. Use one request per event with 1–20 distinct device UUIDs. Each array entry has exactly the fields below.

| Field | Value |
| --- | --- |
| `device_id`, `key_id`, `alg` | The matching discovery values |
| `epk` | Nonzero raw 32-byte ephemeral X25519 public key (43 characters) |
| `nonce` | 12-byte AES-GCM nonce (16 characters) |
| `ct` | Ciphertext followed by the 16-byte authentication tag (22–2800 characters total) |

Encode all binary fields as canonical unpadded base64url. For Companion push v1, use the exact wire source in the UTF-8 context `<lowercase-device-uuid>|<key_id>|<source>`. Derive 32 bytes from the X25519 shared secret with HKDF-SHA256, the raw ephemeral public key followed by the raw recipient public key as salt, and `dollhouse-companion-push-e2ee-v1|` followed by the context as info. Authenticate `v1|<alg>|` followed by the same context as AES-GCM additional data. The encrypted test message contains UTF-8 JSON with `v: 1`, `title` and `body`. The server forwards opaque bytes and can still see routing metadata, timing and sizes.

Encrypted requests have a 64 KiB limit (413). Mixed plaintext fields, malformed envelopes, duplicate recipients or any notification exceeding the [4096-byte APNs limit](https://developer.apple.com/library/archive/documentation/NetworkingInternet/Conceptual/RemoteNotificationsPG/CreatingtheNotificationPayload.html) return 400. The server ignores unknown, foreign, revoked and stale recipients. If none match, it returns 400 `invalid_event` without recording the event. Refresh keys and retry. A successful submission retains only matched envelopes. There is no automatic plaintext fallback.

### Encrypted notification

APNs receives `alert_id`, `source`, `created_at` and a single `dollhouse_e2ee` object with `v: 1`, `alg`, `key_id`, `epk`, `nonce` and `ct`. The collapse ID is the alert UUID. The `aps` dictionary provides a fallback while the [notification service extension](https://developer.apple.com/library/archive/documentation/NetworkingInternet/Conceptual/RemoteNotificationsPG/ModifyingNotifications.html) decrypts locally.

```json
{
  "alert": { "title": "Dollhouse", "body": "New encrypted alert" },
  "mutable-content": 1,
  "sound": "default",
  "category": "INTEGRATION_ALERT"
}
```

## Recent alerts

`GET /api/v1/companion/alerts` returns the mobile user's newest integration alerts first under `alerts`. Each plaintext entry has `alert_id`, `source`, `title`, `created_at` and any supplied `subtitle`, `thread_id` and `deep_link_url`. Bodies are omitted by default. Set `DOLLHOUSE_COMPANION_ALERT_STORE_BODY=true` to include `body` in the feed. This setting does not affect APNs display text.

Encrypted entries contain only `alert_id`, `source`, `created_at`, `encrypted: true` and `encrypted_payloads`, regardless of the body setting. Select the entry for the local device and key, authenticate and decrypt it locally, and validate any resulting link before opening it.

History holds up to 100 alerts per user for 24 hours. History and retry IDs live in memory on one server process, with space for 512 recently updated users. Restart, eviction or routing to another replica can lose history and retry protection. Route related requests to the same process when possible.
