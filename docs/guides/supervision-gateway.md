# AI Supervision Gateway in the Web Console

The console works without a gateway. Leave `DOLLHOUSE_SUPERVISION_GATEWAY_LINKS` unset for standalone use. Integrations shows a setup card. No gateway requests or push polling run for an unlinked account.

## Link an account

Set `DOLLHOUSE_SUPERVISION_GATEWAY_LINKS` in the console server's secret configuration to a JSON object keyed by the console account's exact user ID. Each entry grants that account access to the specified gateway tenant, including its pending decisions and evidence. Use a tenant and scoped token dedicated to that account. There is no default tenant or browser-supplied destination.

| Entry field | Value |
| --- | --- |
| `origin` | HTTPS origin such as `https://gateway.example.org`, without a path, credentials, query or fragment |
| `tenant` | Gateway deployment or account identifier sent as `X-Tenant-ID` |
| `token` | Gateway integration bearer token with the `hki_` prefix |
| `hmacSecret` | Optional shared signing secret for decisions and handoffs |

Restart the console after adding, rotating or removing a link. Refresh the browser to discover the change. Keep the configuration out of public client settings and logs. For local testing, HTTP is allowed only for localhost and explicit loopback addresses. The client rejects redirects, private network destinations and responses over 512 KiB, with a five-second deadline per request.

## Review supervised actions

Open **Supervision Gateway** to see readiness, mode, activity and Supervision Credit usage. During the 30-day read-only grace period, check the entitlement banner and renew through the gateway. The gateway enforces its own policy and entitlements.

Review pending approvals here, in the matching session or in [Companion](companion-push.md). The hosted queue includes up to 100 recent local requests plus the gateway snapshot. With APNs configured, the server checks pending holds every five seconds. Push notifications omit arguments and reasons. An unavailable gateway leaves local requests actionable.

Use the audit ledger to search, sort or filter by mode, decision, status, time range, session ID and correlation ID. Select a row or press Enter for evidence. Escape closes the drawer. Gatekeeper audit links require existing elevated audit access. **Open Deep Trace in Gateway Console** requests a 30-second single-use fragment link for the effect or session. If it expires, request another.

## Protocol

Authenticated console routes under `/api/v1/me/supervision-gateway` expose `link`, `status`, `approvals`, `ledger` and `ledger/:effect_id`. The two POST operations are `approvals/:confirmation_id/decision` and `handoff`. The console supplies the actor and source. Normal CSRF and request-key checks apply. Handoff tickets bypass response replay storage.

The server calls the gateway's `/api/v1/console` API. Each decision includes `actor`, `decision`, `source` and `reason`. The server trims the reason and limits it to 512 characters. A missing or blank reason becomes a description of the action and source, such as `Approved via Dollhouse Console` or `Denied via Companion`.

When signing is enabled, both POST requests include ten ASCII digits of Unix seconds in `X-Console-Timestamp`, a fresh UUID v4 in `X-Console-Nonce` and a 64-character lowercase hex HMAC-SHA256 in `X-Console-Signature`. Each `\n` below represents a single LF byte. Sign the exact UTF-8 JSON body sent on the wire without adding a trailing newline.

| Request | Signed message |
| --- | --- |
| `POST /handoff` | `${tenant}\nhandoff\n${timestamp}\n${nonce}\n${rawJsonBody}` |
| `POST /approvals/:confirmation_id/decision` | `${tenant}\n${confirmationId}\n${rawJsonBody}` |

The word `handoff` is literal. The returned `url` or `handoff_url` must point to the configured origin's `/console` with only `handoff` and the matching `tenant` in its fragment.
