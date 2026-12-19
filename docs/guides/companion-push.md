# Companion push delivery

Enable the hosted Companion API with `DOLLHOUSE_COMPANION_API_ENABLED=true`. Device operations use the application PostgreSQL connection and migration 0074. Configure `DOLLHOUSE_DB_SECRET_KEK` and `DOLLHOUSE_DB_SECRET_KEK_ID` before registration. Registration fails closed if the server cannot encrypt device credentials. Keep the previous wrapping key in `DOLLHOUSE_DB_SECRET_KEKS_RETIRED` until affected devices have registered again.

## Sending alerts

Set `DOLLHOUSE_APNS_TEAM_ID`, `DOLLHOUSE_APNS_KEY_ID`, and `DOLLHOUSE_APNS_BUNDLE_ID`. Set `DOLLHOUSE_APNS_ENVIRONMENT` to `sandbox` or `production`. Delivery selects active devices in that environment and uses each registered bundle as the topic.

Provide exactly one signing key source. Use `DOLLHOUSE_APNS_PRIVATE_KEY_FILE` for a mounted PKCS#8 P-256 key or `DOLLHOUSE_APNS_PRIVATE_KEY` for inline PEM. The dispatcher reads the key on signing and reuses its provider JWT for up to 45 minutes. Restart after rotating credentials to invalidate the cache immediately. Missing push configuration disables delivery while leaving registration available.

Server code can call `companionPush.dispatch(userId, alert)` on the web console composition. The result counts alerts accepted by APNs. Set `timeSensitive` for approval requests. Optional `expiration` uses Unix seconds and `collapseId` groups alerts.

## Device API

Use the Companion mobile grant over HTTPS with scope `companion:mobile`.

- `POST /api/v1/companion/devices` accepts `apns_token` (64–200 hexadecimal characters), `apns_environment`, `bundle_id` (reverse DNS, up to 255 characters), and optional `device_label` (128 characters) and `app_version` (64 characters). Save the returned `device_id` for sign-out. Registering again refreshes the same record and clears any revocation.
- `GET /api/v1/companion/devices` returns active device metadata under `devices`.
- `DELETE /api/v1/companion/devices/:device_id` revokes an active device for the current account. Sign out after this request completes. Unknown, inactive and other accounts’ device IDs all return HTTP 404.
