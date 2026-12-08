# Hosted HTTPS permission hooks (#3367)

Hosted hooks let an installed local AI host consult the owner's hosted
Gatekeeper policy without running a local Dollhouse server. They do not execute
the tool. The client still owns the tool call and its native confirmation UI.

## Routes and authority

`POST /hooks/v1/evaluate` is mounted on `StreamableHttpServer` separately from
MCP `/mcp` and cookie-authenticated Console `/api/v1/*`. It requires a Hook Token,
not an OAuth token or Console cookie. Hook Tokens grant **only**
`permission:evaluate`: they cannot invoke MCP tools, mutate elements, approve
requests or change authority mode. Non-loopback requests require HTTPS. The
server honors forwarded TLS only through its explicitly trusted proxy chain;
an arbitrary `X-Forwarded-Proto` header cannot authorize plaintext traffic.

Credentials are opaque `dhk_<uuid>.<random-secret>` values. PostgreSQL stores only
a SHA-256 hash, user/installation/host binding, credential revision, optional
session pin, binding mode, zero-session policy, expiry, revocation and usage
timestamps. Account disable/deletion or authorization-version changes invalidate
old credentials. Rotation invalidates the previous token and pending approval
bindings; it preserves a pin even when that session has disconnected. Binding
changes increment the revision without extending expiry. Tokens expire after
1–90 days (default 30). Revoked credentials cannot be resurrected by rotation.

The authenticated record alone selects user, installation and host. Wrapper
body/query/session headers cannot select a session. Native Claude's routine
`session_id` field is untrusted context and is ignored, never used as authority.

Session selection is shared with Phase 0:

- An explicit owner pin selects exactly that verified session. Missing, closing,
  disconnected or expired presence returns `503` with
  `{ "status": "outage", "code": "session_unavailable" }`.
- Unpinned installations default to the strictest union of all verified active
  sessions for the authenticated user and host: **deny > confirm > allow**.
  Opening another permissive session cannot weaken a restrictive session.
- Optional `strict-single` requires exactly one session. With no sessions the
  default is outage. The owner may explicitly choose a nonempty baseline of
  tenant-owned policy elements instead. A pin never falls back to a baseline.
- Presence identity and membership are rechecked around evaluation. Oversized
  inventories or unavailable policy records cause outage, never a truncated
  union or fallback to the newest/leader session.

The policy reader includes the originating live MCP handler's active elements
and executing agents, plus canonical tenant Console activations. Ensembles are
expanded with bounded recursion. A dashboard snapshot alone is not authority.
**Current deployment limit:** evaluation requires the selected session's live
collector on the serving replica. A session on another replica without an
available verified collector causes outage. Use a single replica or routing
that reaches the originating collector; this release does not claim distributed
cross-replica policy evaluation. All selected union members must be available.

Stage 3 ownership detection is pure in hosted evaluation. When ownership policy
is active, GitHub/git mutation intents require confirmation with a message that
a local server or policy relay is needed for local git ownership checks. The
hosted route never constructs a `GhOwnershipResolver` or runs `gh` remotely.

## Owner setup and lifecycle

Run the following command to detect and configure the AI coding tools on your
device. Select the tools you want and approve the setup request in your signed-in
browser. The installer receives credentials directly over HTTPS.

```bash
npx -y @dollhousemcp/hooks setup
```

In Console, **Connect → Local Hooks** shows the command for the current deployment,
including `--endpoint 'https://beta.dollhousemcp.com'` on Beta. On a remote
terminal, add `--no-open` and open the printed URL on a device where you can
sign in. Use `dollhouse-hooks status` to inspect settings and profiles after
installation. Local Hooks are available on every plan.

The public device API issues a ten-minute request with a short browser setup
code and a separate random device code. The database holds the SHA-256 digest
of the device code. The browser verifies your Console session and shows the
device name and tools before approval. Approval creates 30-day credentials
through the same store as manual setup. It records the approving account and
seals the CLI response using AES-GCM with a key derived from the deployment's
Console secret. PostgreSQL commits credential issuance with approval and
atomically deletes the handoff on the first successful poll. The browser
receives installation metadata. The device code and tokens stay in HTTPS
response or request bodies until the CLI writes the private profiles.

The Console lists installations, expiration, last use, session pins and a
redacted decision feed. Pinning, binding, rotation and revocation are
cookie/CSRF-protected owner actions. Hook Tokens grant permission evaluation
only. Manual mint and rotation return a token once and bypass the persisted
response idempotency cache.

For managed or headless setups, expand **Advanced / Manual Setup** and use the
generated command:

```bash
npx -y @dollhousemcp/hooks install --platform claude-code \
  --endpoint 'https://hooks.example.test/hooks/v1/evaluate' \
  --installation-id '<installation UUID from Console>'
```

The token is entered in a hidden interactive terminal prompt. Do not put it in
argv, shell history, an AI tool environment or a transcript. Setup validates the
target before prompting. It installs the existing native adapter and an
owner-private mode-0600 profile under `~/.dollhouse/run/`:

```json
{
  "version": 1,
  "mode": "remote",
  "endpoint": "https://hooks.example.test/hooks/v1/evaluate",
  "token": "<one-time Hook Token>",
  "installationId": "<installation UUID>"
}
```

Only explicit owner setup switches to remote mode. It retains a prior private
profile backup; startup repair preserves the remote target and credential.
AI host command settings contain the installed wrapper path, not the token or
an ephemeral session ID. Existing unrelated hooks are preserved. Windsurf also
maintains Devin's `.devin/hooks.json` registration. The local owner pin/rotate/
revoke commands refuse remote profiles: manage those credentials in Console.
Local outage hand-off/resume remains a separate owner-only mechanism.

`--high-risk-only` is an optional Claude Code/VS Code preset:
`Bash|Write|Edit|MultiEdit|NotebookEdit|WebFetch|mcp__.*`. It deliberately does not
mediate read-only tools; use it only if that matches the owner's policy. Other
hosts retain their native matcher syntax and are not silently given a preset
whose semantics differ.

An unknown setup result requires inspecting the retained profile and settings
before retrying. Dismiss the one-time secret in Console after saving it. No
installer starts a daemon or installs anything on the hosted server.

## Wrapper versus native HTTP privacy

The default shell-wrapper route strips `Write.content`, `Edit.old_string`,
`Edit.new_string` and `NotebookEdit.new_source` **before** HTTPS transport while
preserving `file_path`. Commands are evaluated in server RAM. Authentication is
sent to curl via `--config -` stdin, never a bearer header in argv or an exported
token. Curl ignores user curl configuration, makes a direct verified TLS request
(no redirect or insecure mode), uses a 2-second connection timeout and the
existing short total deadline. A DNS/connect failure creates a private,
credential/target-bound 20-second local probe cooldown. It does not grant
permission. An authenticated successful evaluation clears applicable cooldown
and the existing bounded owner hand-off; an unrelated GET or unverified reply
cannot clear either.

Claude Code also supports native HTTP hooks. Console can explicitly reveal a
private managed-settings fragment using `type: "http"`, an exact
`allowedHttpHookUrls` allowlist, `allowManagedHooksOnly: true`, timeout 10 and
`onFailure: "block"`. Use a Claude version that supports these fields; validate
its failure behavior before relying on it. See the
[official Claude hook reference](https://code.claude.com/docs/en/hooks).

**Native HTTP sends raw `tool_input`, including file bodies, over TLS into
server RAM.** Request JSON is limited to 256 KiB; oversized or malformed native
calls are refused. Use wrappers for large file edits. Its literal Authorization header makes the managed settings a
credential-bearing file: deploy with mode 0600 through the owner's trusted
administrator, never Git or an environment variable. This is an explicit
alternative to the token-free wrapper registration, not an automatic install.
Native responses use Claude's `hookSpecificOutput.permissionDecision` format.
Wrapper responses additionally carry an installation-bound marker which the
local wrapper validates and removes before native host output.

Neither mode persists raw Bash commands, file content, request bodies, policy
content, free-form reasons or response bodies in the decision audit. Decision
rows contain only tenant/installation/credential IDs, fixed tool/decision/reason
metadata, verified session IDs and a `toolRedaction` HMAC. Credential values are
also recognized by the shared review redactor. Hosted approval storage is
narrowed to HMAC-only input digests even if raw retention is enabled for other
MCP operations. The existing private local diagnostics retain only metadata,
with mode 0600 and bounded size/age rotation. Transport/storage operators must
also avoid adding request-body logging outside this route.

## Confirmation and outages

Claude Code, VS Code, Grok Build (Cursor) and Antigravity preserve native `ask`. Deny-only
Codex, Gemini and Windsurf/Devin get a denial naming an ordinary Console session
approval request. The owner reviews the original call locally, approves the
**single-use** request in Console Sessions and retries; no long-poll runs inside
a hook timeout. The policy is evaluated again before a grant can be consumed.
Approval HMACs bind installation, credential identity/revision, verified session, current
policy and evaluated input. Changed input/policy/binding cannot spend a grant.
Grants are prepared without consumption. Only a fully verified allowing union
can consume all required grants and its allowing audit in one transaction; partial approvals, denials
and outages spend none. Durable unique consumption receipts prevent concurrent
or replayed spending. Session confirmation persistence merges per-record deltas
under a row lock and refuses overlapping stale changes, preserving independent
requests, Console decisions and live MCP prompt/confirmation state.

Grok Build (Cursor) uses the canonical platform ID `cursor` for credentials,
verified sessions and local profile filenames. Setup accepts `grok-build` and
`grok` aliases and detects either `~/.grok` or `~/.cursor`. The Agents Window
uses `~/.cursor/hooks.json`. When `~/.grok` exists, setup also registers
`~/.grok/hooks/dollhouse-gatekeeper.json`. Its command uses the `cursor`
credential and emits Claude-compatible PreToolUse decisions.

For wrappers, "exact input" means the minimized evaluated input: stripped file
bodies are deliberately not available for approval binding. Native HTTP binds
the full received input. A baseline confirmation without a verified session
cannot create a session approval for a deny-only host; keep a session connected
for that workflow.

No verified session, invalid/revoked token, unknown policy, storage failure or
quota refusal stays distinguishable as outage. Rate limiting uses durable
sliding windows: installation burst 60/5 seconds and sustained 300/minute; user
burst 120/5 seconds and sustained 1200/minute. Quotas are tenant-isolated and
shared across replicas. Bounded per-user local admission prevents one burst
from exhausting the database pool. Refused calls may conservatively consume
other windows; a retry does not reset the budget. Rate refusal returns 429;
other availability failures normally return 503. Existing #3344 native outage
confirmation/deny behavior and owner-controlled, audited, time-limited local
hand-off remain separate from server authority.

## Verification

Tests cover real installed wrappers for all seven hosts over trusted fixture
TLS, native Claude input, client minimization and stdin-only auth, originating
live MCP policy, tenant/session/pin/union behavior, Console CSRF and scope
separation, single-use approvals, remote installer preservation, private
cooldown state and PostgreSQL RLS/credentials/audit/concurrent quotas. All
fixtures use disposable homes, portfolios, credentials and databases. No live
installation or hosted deployment is part of this change.
