# First connection in the Hosted Console

Open `/ui?client=cursor` (or `claude-code`, `vscode`, `claude`, `codex`,
`antigravity`) to open Connect with that client selected. Unknown, empty and
repeated selectors fall back to the ordinary selection; they never become HTML
or a return destination. An explicit valid client opens Connect even when a
`tab` parameter names another section.

For an account with no live or retained historical MCP sessions, the Console
opens Connect's three-step checklist: pick a client, connect and authorize, then
verify a live session. Clicking a setup link or copying a command does not
complete authorization. The green badge requires the existing authenticated
live-session response to report an active session for the selected client. This
is connection verification, not proof that every tool is authorized. Use a
harmless Dollhouse tool in the client to check tool access.

The live check refreshes every five seconds while a first-run checklist is open
and visible, pauses off-tab, and stops automatically after ten minutes. Refresh
remains available. An unavailable session/history lookup does not mean zero
sessions and does not enroll an existing account into first-run onboarding.
Existing users retain their normal requested tab and connection catalog.

## Configuration and history

The Hosted Console connection name defaults to `dollhouse`. An operator may set
`DOLLHOUSE_DEFAULT_CONNECTION_NAME` to 1–64 ASCII letters, numbers, underscores
or hyphens, starting with a letter or number. Invalid or unset values fall back
to `dollhouse` without preventing startup. A user may still choose an unused
connection name in Connect; saved client configuration is never renamed by the
Console. The validated default is sent as public metadata alongside the
existing `GET /api/v1/me/sessions` response, not injected into inline scripts.

First-run detection checks the authenticated user's retained
`runtime_session_presence` and persisted `sessions` rows, including inactive
records. It does not count Console cookie sessions. The history query uses the
same system database context as runtime presence, with explicit parameterized
user constraints on both tables; it returns only a boolean. Retained session
state is conservatively treated as prior usage. This is not a new permanent
tracking ledger: explicit history deletion/retention can remove those records.
No migrations, dependencies, endpoints or permanent onboarding flags are added.
Hosted metadata is opt-in at the existing shared-database Console registration;
local open-source `--web` and file-backed startup do not acquire this check.

## Login and invitation signup

Sign in preserves only an allowlisted `client` and known Console tab. The BFF
stores the validated relative return path in its existing PKCE login transaction;
OAuth callback URIs, state validation and authentication authority are unchanged.

The invitation claim page accepts only the optional presentation selector in
its query. Credential query parameters remain refused; invitation credentials
stay in the fragment and are removed before network operations as before. A
valid selector is retained in a ten-minute Secure, HttpOnly, SameSite=Lax
`__Host-dh_connect_client` hint cookie through GitHub enrollment. On successful
activation it becomes a validated relative Console login destination and the
hint cookie is cleared. The cookie contains no credential/account identity and
is never authentication, policy, redirect-origin or enrollment authority.
Invalid or duplicate hints are discarded. This browser-scoped hint is
last-selection-wins across concurrent invitation tabs; it cannot change which
account or invitation is activated.

Connect's local/hosted comparison opens without replacing the current setup.
It explains separate portfolios and points to local installation instructions.
Pairing local tools with a hosted account remains a separate, optional hook
setup; the checklist does not create credentials or install hooks.
