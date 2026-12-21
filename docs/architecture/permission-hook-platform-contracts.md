# Permission Hook Platform Contracts

This document is the authoritative contract for DollhouseMCP permission hook output across the supported local clients.

Keep this file in sync with:
- `src/handlers/mcp-aql/evaluatePermission.ts`
- `scripts/pretooluse-dollhouse.sh`
- `tests/unit/di/permissionServerIntegration.test.ts`
- `tests/integration/hooks/permission-hook-docker.test.ts`
- `tests/integration/mcp-aql/permission-flow-platform-adapters.test.ts`

## Principles

- Every supported hook client has one explicit, documented stdout contract.
- Shared shell wrappers normalize server output to the installed host's hook contract.
- If a client expects structured JSON, DollhouseMCP should emit that structure explicitly for supported decision paths.
- Windsurf is the exception: its hook contract is exit-code based instead of stdout-JSON based.
- Hook installation assets must point each client to the wrapper script that matches its contract.

## Contract Matrix

`verifiedHookHost` in `src/utils/localPermissionHookSessions.ts` is the canonical client-name alias registry (for example, `devin-desktop` and `devin` map to `windsurf`).

| Client | Installed hook script | Permission platform id | Expected hook result |
| --- | --- | --- | --- |
| Claude Code | `pretooluse-dollhouse.sh` | `claude_code` | JSON on stdout: `hookSpecificOutput.hookEventName = "PreToolUse"`, `permissionDecision = "allow" | "deny" | "ask"` |
| Codex | `pretooluse-codex.sh` | `codex` | Allow: exit `0` with zero stdout bytes. Deny: JSON on stdout: `hookSpecificOutput.hookEventName = "PreToolUse"`, `permissionDecision = "deny"`, `permissionDecisionReason` optional |
| Cursor | `pretooluse-cursor.sh` | `cursor` | JSON on stdout: `{ permission: "allow" | "deny" | "ask", reason? }` |
| VS Code / Copilot | `pretooluse-vscode.sh` | `vscode` | JSON on stdout: Claude-compatible `hookSpecificOutput` payload |
| Custom (Standard PreToolUse) | `pretooluse-custom.sh` | `custom` | [v1 hook wire contract](../reference/hook-wire-contract.md) with `allow`, `deny` or `ask`. Outages always deny. |
| Antigravity | `pretooluse-antigravity.sh` | `antigravity` | JSON on stdout: `{ decision: "allow" | "deny" | "ask" | "force_ask", reason? }` |
| Gemini CLI | `pretooluse-gemini.sh` | `gemini` | JSON on stdout: `{ decision: "allow" | "deny", reason? }` |
| Windsurf | `pretooluse-windsurf.sh` | `windsurf` | Exit `0` to allow, exit `2` to block; denial reason goes to stderr |

## Input Normalization

The wrappers normalize each client's native payload into the shared `/api/evaluate_permission` request shape:

```json
{
  "tool_name": "Bash",
  "input": { "command": "git status" },
  "platform": "cursor",
  "cwd": "optional"
}
```

`cwd` is forwarded verbatim when the client supplies it. The ownership policy
(below) uses it so `gh` can infer the repository and current branch.

Client-specific normalization includes:
- VS Code: converts `runTerminalCommand` and related names into `Bash`
- Windsurf: converts `pre_run_command` and `pre_mcp_tool_use` events into standard `tool_name` + `input`
- Codex/Cursor/Gemini wrappers: primarily set the platform id and delegate to the shared shell bridge

## Upgrade and startup readiness

A follower leaves the shared hook scripts in place while a live pre-2.1 leader
owns the advertised permission port. Restart older MCP client sessions to let
a compatible leader bind and resume startup repair. A legacy HTTP 200 decision
without the installation marker produces `server_version_mismatch`. The bridge
still applies the host's outage policy.

The console publishes leadership and the permission port only after binding.
An initialized stdio client loading policy reports `session_initializing` through
the existing listener. Its private startup record cannot evaluate requests.
An unpinned union waits for complete membership before allowing a request.
A verified denial still takes precedence.

The [Antigravity MCP handshake](https://github.com/google-antigravity/antigravity-cli/issues/701)
uses `antigravity-client`. The exact labels `antigravity` and `antigravity-cli`
also resolve to Antigravity. Unconfirmed labels such as `antigravity-mcp-client`
and `google-antigravity` are excluded. [Codex MCP](https://github.com/openai/codex/issues/16485)
uses `codex-mcp-client`. The generic labels `codex-cli` and `copilot` remain
excluded from session verification. For an unrecognized client, set
`DOLLHOUSE_HOOK_HOST=<platform>` in the MCP server configuration for that host,
then restart the client. This selects a host. A live, initialized connection
with loaded policy must still publish a verified lease.

## Verified installation and session binding (#3359)

Each host gets a separate owner-only (0600 on POSIX) profile under
`~/.dollhouse/run/hook-config-<host>.json`. Host filenames use the installer names
(`claude-code`, `codex`, `cursor`, `vscode`, `gemini-cli`, `windsurf`, `antigravity`).
Profiles contain `{ version: 1, mode: "local", endpoint: null, token, installationId }`.
`DOLLHOUSE_RUN_DIR`, when configured by the owner, overrides the runtime root
consistently for installation, repair, markers, diagnostics, verification and
connection presence. Tests must explicitly isolate that override as well as HOME.
Local curl transport ignores user curl configuration and bypasses proxies, so a
loopback credential cannot be forwarded through ambient proxy settings.
Tokens are generic opaque Bearer credentials, scoped only to read-only permission
evaluation. They are independent of console tokens and PID port discovery.
Host settings contain only the wrapper command, never tokens or ephemeral sessions.
The bridge supplies Authorization using `curl --config -` on stdin, with xtrace
and export-all disabled before reading credentials. It normalizes input in one jq
pass and responses in one pass (a third pass is used on an authority-cache miss).
Write/Edit/NotebookEdit/MultiEdit bodies are removed before HTTP transmission;
file paths and other policy-relevant arguments remain.

The evaluation route rejects body/query/header session claims, including ones
that happen to match a real session. It derives the host and installation solely
from the authenticated profile. Resolution is:

- An explicit owner-selected `pinnedSessionId` always takes precedence. Only that
  exact verified active connection can evaluate; disconnect/absence means
  `503 { status: "outage", code: "session_unavailable" }`.
- Otherwise `bindingMode` defaults to `host-strictest-union`: all verified active
  connections of the authenticated host evaluate their own policy. Zero means
  outage; one uses its policy; multiple aggregate **deny > ask/confirm > allow**.
  A verified still-active denial returns immediately and cancels pending peer
  requests; another session's slow or failed lookup cannot replace it with an outage.
  No leader, newest session, or caller claim selects policy.
- Optional `strict-single` refuses multiple matching connections with the same
  outage. `pinned` requires an explicit pin. Closing connections and membership
  changes invalidate an in-flight unpinned selection rather than weakening it.

Initialized local MCP connections publish private leased presence with an
independent connection UUID, after activation restoration is ready. Exact SDK
client names identify the host; owners can explicitly configure a nonsecret
`DOLLHOUSE_HOOK_HOST` on the MCP process for clients with unrecognized names.
Exact initialization aliases include Gemini CLI's
[`gemini-cli-mcp-client`](https://github.com/google-gemini/gemini-cli/blob/b2f046fbe32d697a19fd5ea6882e82febcfd24f2/packages/core/src/tools/mcp-client.ts)
and VS Code's product `nameLong` (for example `Visual Studio Code`), sent by its
[MCP request handler](https://github.com/microsoft/vscode/blob/0b29fac4db82c16c6e2dfd151692c1645b27031c/src/vs/workbench/contrib/mcp/common/mcpServerRequestHandler.ts).
Unknown clients remain unavailable rather than being guessed from ambient
terminal variables. The local broker calls each originating connection's real
MCP-AQL evaluator with its captured context and its live policy collector,
including executing-agent policies. No logical `session_id` parameter is used:
persisted/dashboard reports cannot supply hook authority.
Loopback peer requests and responses use nonce-bound HMAC authentication; peer
keys stay in owner-private server state and are never transmitted. Framing has a
short deadline, while policy evaluation can use up to the bridge's 20-second
maximum network budget; each host retains its own shorter request deadline. A disconnected
connection removes its own presence; an expired lease on a still-live process is
an outage. PID liveness alone never authenticates a policy response.

Successful HTTP decisions carry an internal version/installation marker that the
bridge validates and removes before native host output. An older unauthenticated
server cannot silently satisfy an upgraded hook. Other API routes retain their
existing console/JWT authentication. Neither hook HTTP nor MCP tool input exposes
credential mutation or outage-hand-off setters.

Startup upgrades installed assets and provisions legacy installations once;
issued profiles, pins, installation IDs and revocation state are preserved.
A missing issued profile requires owner restoration from a private backup;
startup never recreates it as an unpinned, unrevoked installation. Unsafe profile
permissions, links, ambiguous copied tokens and malformed state refuse evaluation.
Windsurf registration also supports `.windsurf/hooks.json` and `.devin/hooks.json`
alongside `.codeium/windsurf/hooks.json`, preserving other hooks.

Owners with existing console authenticator enrollment can invoke the offline
`node <package>/dist/cli/permission-hook-owner.js` command in their terminal:
`pin PLATFORM SESSION`, `mode PLATFORM host-strictest-union|strict-single`,
`revoke PLATFORM`, `rotate PLATFORM`, `handoff MINUTES`, or `resume`.
PLATFORM is the permission platform ID in the matrix. Owner-side presence files
under `~/.dollhouse/run/hook-sessions/` contain the connection `id` and
`hostPlatform` used for a pin; inspect only those fields, never expose peer keys. Each command requires fresh
hidden authenticator/backup-code entry, never an argument or environment secret.
The hand-off is local, audited, separate from server authority, lasts 1–15 minutes,
and only defers during an outage. Authenticated recovery clears it automatically;
an unverified response or a later GET cannot clear it. Expired state cannot enable
hand-off. This owner-private-file boundary does not claim isolation against arbitrary
same-UID code that can rewrite the installation itself.

Phase 1 (#3367) activates `mode: "remote"` with the fixed
`https://<host>/hooks/v1/evaluate` endpoint. Local mode remains independent;
remote Hook Tokens are not accepted by the local credential verifier. See
[Hosted HTTPS permission hooks](hosted-permission-hooks.md) for installation,
privacy, approvals, durable credentials and the current replica-affinity limit.

## Ownership Policy Stage

Issue #3153 adds an authorship-aware stage between static classification and
element policies, applied identically to `evaluate_permission` (hooks) and
`permission_prompt` (`--permission-prompt-tool`):

- Detected mutations: `gh pr merge|update-branch|edit|close|ready|reopen|lock|unlock`,
  `gh issue edit|close|reopen|delete|transfer|lock|unlock|pin|unpin`, mutating
  `gh api` calls on `repos/*/pulls/N` or `repos/*/issues/N`, `git push` to a
  branch that is the head of an open PR, GitHub MCP write tools
  (`merge_pull_request`, `update_pull_request`, `update_pull_request_branch`,
  `update_issue`, `push_files`, ...) and Dollhouse `integration_request`
  writes to the same REST paths.
- Not detected (always pass this stage): views, diffs, checks, comments and
  reviews on any PR or issue.
- Ownership is resolved once per explicit target per session through the
  operator's own `gh` authentication and cached; current-branch lookups are
  never cached because a checkout can change what "current" means.
- Decision: author is the configured owner or a listed teammate → pass;
  otherwise `DOLLHOUSE_GITHUB_OWNERSHIP_POLICY` decides (`confirm` → `ask`,
  `deny` → `deny`). A failed lookup, an unknown owner identity or an
  unidentifiable target always yields `ask` (fail closed). An element
  `denyPatterns` match still wins over an ownership `ask`.

## Antigravity

The shared adapter keeps the Antigravity 2.0.45 registration format and native
reply shape. When upgrading the standalone hook, use the installer to update
the wrapper and provision its private profile. Copying the wrapper alone omits
the shared runtime and credentials.

A named entry with `enabled: false` remains disabled during installation. The
installer reports `installed: false` and `configured: false` with prepared assets;
status follows later enable/disable changes in `hooks.json`.

The global installer merges the named `dollhouse-gatekeeper` entry into
`~/.gemini/config/hooks.json`. It preserves unrelated top-level keys, events,
and hooks, retains indentation/newline style, and backs up changed settings.
The entry contains `PreToolUse: [{ matcher: "*", hooks: [{ type: "command",
command: "<shell-quoted installed pretooluse-antigravity.sh>", timeout: 10 }] }]`.
The installed wrapper is executable. Reinstallation is idempotent. Status checks
validate the command, matcher and timeout, rather than trusting a marker alone.

For an explicit project-local registration, call `installPermissionHook(
'antigravity', { workspaceDir })`; this targets `.agents/hooks.json` under that
workspace instead of the global file. The host marker reports the last selected
installation scope. `uninstallAntigravityPermissionHook({ workspaceDir })` removes
only that scope's exact installed command and retains other hooks and shared
assets. Omit `workspaceDir` for global install/removal. No workspace is selected
implicitly from the current directory.

Antigravity sends camelCase `toolCall: { id, name, args }` and `hookEventName:
"PreToolUse"`. The wrapper normalizes:

- `run_command` / `args.CommandLine` to `Bash` / `input.command`.
- `edit_file`, `write_file`, `read_file` / `args.Path` to `Edit`, `Write`, `Read`
  / `input.file_path`. Edit and write requests retain the path but omit body
  fields such as `Replacement` and `Content` before transmission.
- `call_mcp_tool` to its MCP tool name and nested arguments. A separate server
  and tool name become `mcp__<server>__<tool>`; already-qualified names stay intact.
  Both camelCase and snake_case MCP argument keys are supported.
- Unknown tools retain their original name and complete argument object.
- In 2.0.45, a nonempty `DOLLHOUSE_SESSION_ID` took precedence over
  `conversationId`. The shared adapter forwards neither value as a policy
  session. The authenticated installation and verified MCP connections select policy.
- `cwd`, `modelName` and `toolCall.id` to working directory, model and tool-use
  identifiers. `lastUserInput` is not forwarded.

The shared bridge authenticates the request with the installation's Bearer
token and checks the version and installation ID in the reply. It strips the
internal marker before returning only `decision` and an optional string `reason`
on stdout with exit code `0`. The evaluator preserves `ask`. The wrapper also
accepts `force_ask`, though the policy engine generates only allow, deny or ask.

The standalone 2.0.45 hook allowed every call on failure. The shared adapter
applies the outage rules below to missing or mismatched reply markers, malformed
input or output, discovery failures, connection failures, timeouts and HTTP errors.
By default, high-risk or unclassifiable calls return `ask` and low-risk calls
return explicit `allow`. Authority `off` returns explicit `allow` without a request.
The adapter makes at most one HTTP attempt, capped at five seconds even when
the shared timeout or retry settings are higher, to fit the ten-second host deadline.
This adapter does not install or change any live settings until explicitly invoked.

## Outage Behavior

The following outage rules apply to all seven installed adapters. An outage is
distinguishable from a successful policy decision; it never selects a fallback policy session.

Missing port discovery, malformed hook input, exhausted connection retries,
unexpected HTTP replies, and responses with `{"status":"outage"}` all use the
same outage rules.

| Client or hook event | High risk or unclassifiable | Low risk or authority off |
| --- | --- | --- |
| Antigravity | `decision: "ask"` | `decision: "allow"` |
| Claude Code and VS Code | `hookSpecificOutput.permissionDecision: "ask"` | No output |
| Cursor `preToolUse` | `permission: "deny"` with `user_message` | No output |
| Cursor `beforeShellExecution` and `beforeMCPExecution` | `permission: "ask"` with `user_message` | No output |
| Codex | `hookSpecificOutput.permissionDecision: "deny"` | No output |
| Gemini CLI | `decision: "deny"` with `reason` | No output |
| Windsurf | Exit `2` with the reason on stderr | Exit `0`, no output |

Codex, Gemini CLI, Windsurf, and Cursor's installed `preToolUse` event cannot
require a native prompt. Their hooks block a high-risk operation during an
outage. Cursor's dedicated shell and MCP events can request a prompt when those
events are configured.

The first high-risk call in an outage shows the failure and recovery steps.
The warning distinguishes a missing port or refused connection from a
timeout. A `session_unavailable` warning points to hook authentication, and
hook input errors give configuration advice without using the outage warning
marker. Later calls show the short reason. A valid evaluation clears the marker.

The default high-risk tools include Bash, PowerShell, Monitor, Write, Edit,
MultiEdit, NotebookEdit, WebFetch, and Cursor Delete. Native names such as
Gemini's `run_shell_command` use their equivalent tool's classification. An
unidentifiable call uses the high-risk outcome.

During an outage, MCP calls are high-risk unless their tool name starts with
a whole read-only verb (`get`, `list`, `read`, `search`, `find`, `view`,
`describe`, or `status`) and contains no write, execute, or joining word.
The hook checks whole words separated by underscores, hyphens, periods,
colons, slashes, or camel case. For example, `get_settings` defers, while
`get_or_create_issue` is high-risk. `query` is high-risk. The explicit
`fetch-without-side-effects` name also defers. Classification uses the tool
portion of both `mcp__server__tool` and Cursor `MCP:tool` names.

`DOLLHOUSE_HOOK_OUTAGE_HIGH_RISK_TOOLS` overrides the space-separated
high-risk tools. `DOLLHOUSE_HOOK_OUTAGE_MCP_READ_ONLY_PATTERN` overrides the
Bash extended regular expression for a leading read-only word. The existing
`DOLLHOUSE_HOOK_OUTAGE_MCP_HIGH_RISK_PATTERN` can promote an MCP call to
high risk. Matching ignores case. Empty values use the defaults, and an
invalid expression keeps MCP calls high-risk.

## Runtime Configuration Bounds

The shared shell configuration helper (`scripts/permission-hook-config.sh`) validates the runtime tuning knobs before any wrapper uses them:

| Variable | Default | Minimum | Maximum | Notes |
| --- | --- | --- | --- | --- |
| `DOLLHOUSE_HOOK_AUTHORITY_CACHE_TTL_SECONDS` | `2` | `0` | `30` | Controls how long hook wrappers reuse the authority-mode cache before rereading `permission-authority.json` |
| `DOLLHOUSE_HOOK_MAX_RETRIES` | `2` | `0` | `5` | Caps transient retry loops for the HTTP permission call |
| `DOLLHOUSE_HOOK_INITIAL_TIMEOUT` | `5` | `1` | `30` | Initial curl timeout in seconds before exponential backoff doubles it |
| `DOLLHOUSE_HOOK_REQUEST_BUDGET_SECONDS` | `15` | `1` | `20` | Total network retry budget in seconds, including backoff |

Invalid or out-of-range values are clamped or reset to the defaults.
Each attempt is capped at the time remaining in the budget. Keeping the budget
below the host's hook timeout leaves time to emit the outage decision.

## Platform-Specific Behavior Notes

- Codex `PreToolUse` currently supports deny/block only; explicit `permissionDecision: "allow"` and `"ask"` are parsed by Codex but not supported, so DollhouseMCP leaves the allow path as zero stdout bytes.
- Codex allow/no-op tests must assert exact empty stdout, not `trim() === ""`, because even a lone newline is still hook output.
- All seven wrappers use the shared authenticated transport, normalization and outage logic. Antigravity retains its shorter one-attempt deadline.
- Windsurf is intentionally different: it never emits a JSON allow/deny envelope. It returns exit code `0` to allow and `2` to block.
- Startup hook asset repair runs sequentially because several hosts share `~/.dollhouse/hooks/pretooluse-dollhouse.sh` and `permission-port-discovery.sh`; concurrent rewrites were flaky on Windows.
- Startup repair results are surfaced through:
  - `get_build_info`
  - `/api/permissions/status`
  - `/api/health`
- Shared hook diagnostics use `~/.dollhouse/run/permission-hook-diagnostics/permission-hook-diagnostics.jsonl`. At 50 MiB or after 24 hours, the active log rolls into a separate `rotated-*` directory beside it. Every log is owner-only (0600), and every segment is retained for the owner to manage. Records contain tool name, stage, outcome, platform, timestamp, retry timing, curl exit status, and a fixed metadata-only reason code. File bodies, raw input, payloads, tokens and raw responses are never diagnostic fields. The runtime health and status endpoints show the latest record. Earlier logs at `~/.dollhouse/run/permission-hook-diagnostics.jsonl` and any owner-managed archive remain untouched.
- The diagnostics CLI accepts only that fixed destination under `DOLLHOUSE_RUN_DIR` (default `~/.dollhouse/run`). The runtime root must already exist, belong to the current user, and not be a symlink or group/other-writable. The writer derives its destination from the canonical configured root; arbitrary CLI paths and alternate `DOLLHOUSE_HOOK_DIAGNOSTICS_LOG` destinations are refused. Diagnostic directories remain 0700 and symlink/hardlinked logs are refused. Logging refusal does not change a hook's permission decision or its outage policy.

## Example Payloads

### Claude Code / VS Code allow

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow"
  }
}
```

### Claude Code / VS Code deny

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "Command blocked by active Dollhouse policy."
  }
}
```

### Codex allow

Codex `PreToolUse` allow is a zero-byte stdout success path:

```text
[no stdout]
```

### Codex deny

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "Command blocked by active Dollhouse policy."
  }
}
```

### Cursor allow

```json
{
  "permission": "allow"
}
```

### Cursor deny

```json
{
  "permission": "deny",
  "reason": "Command blocked by active Dollhouse policy."
}
```

### Gemini CLI allow

```json
{
  "decision": "allow"
}
```

### Gemini CLI deny

```json
{
  "decision": "deny",
  "reason": "Command blocked by active Dollhouse policy."
}
```

## Verification Matrix

- All seven installed wrappers against the production route, real SDK initialization, verified presence and originating evaluators: `tests/integration/hooks/verified-hook-sessions.test.ts`
- Credential, selection, peer, owner-control, repair, minimization and rotation units: `tests/unit/utils/permissionHook*.test.ts`

- Antigravity executable adapter: `tests/integration/hooks/antigravity-permission-hook.test.ts`
- Antigravity install/status/remove: `tests/unit/utils/antigravityHooks.test.ts`
- Direct shell execution coverage:
  - `tests/unit/di/permissionServerIntegration.test.ts`
- Adapter-level formatter coverage:
  - `tests/integration/mcp-aql/permission-flow-platform-adapters.test.ts`
- Dockerized wrapper coverage:
  - `tests/integration/hooks/permission-hook-docker.test.ts`
- Install/entrypoint wiring coverage:
  - `tests/unit/utils/permissionHooks.test.ts`

## Release Checklist

Before changing a hook contract:
- update this document first
- update `evaluatePermission.ts` and any wrapper scripts
- update the direct shell tests
- update the adapter tests
- update the Docker hook tests if the platform is covered there
- confirm the install-hook tests still point the client at the correct wrapper script

## Account-linked local setup (`connect`, #3379)

```sh
npx @dollhousemcp/mcp-server connect --url https://mcp.dollhousemcp.com --with-hooks
# Explicit automation selection (browser consent is still required):
npx @dollhousemcp/mcp-server connect --client claude-code,codex --with-hooks --non-interactive
# No network, login, or writes:
npx @dollhousemcp/mcp-server connect --client cursor --with-hooks --dry-run
```

`connect` registers hosted MCP URLs in selected **user** configurations. It does
not start a local MCP server, install a service, change `--web`/file-mode auth or
meter local use. Without `--with-hooks` it leaves hooks alone. The default
connection name is `dollhouse-beta`; `--name` chooses another unused name.
Existing conflicting entries are refused, never silently replaced. JSONC
comments and unrelated settings are preserved; Codex uses an appended TOML table.

The setup client `dollhouse-connect` uses authorization-code PKCE S256, fresh
cryptographic state/verifier, a three-minute browser deadline, and an ephemeral
`127.0.0.1` listener at `/callback`. Callback host/state (including duplicates)
and same-origin issuer/endpoints are checked. HTTPS is mandatory except on real
loopback development origins. This client receives no refresh token and keeps
its OAuth access token only in memory. **Each AI client still performs its own
native MCP OAuth login** on first connection; setup neither copies tokens into
client settings nor modifies another client's private OAuth cache.

With hooks, the browser explicitly consents to `hooks:pair`. Only a verified
OAuth bearer naming this setup client and this scope can use `POST /hooks/v1/pair`.
The server resolves the canonical account, issues an existing-schema hook
credential for the selected platform, and returns a remote profile. Request
bodies cannot select a user, session, pin, baseline, or broader scope. Cookie
sessions and `dhk_` tokens do not grant pairing authority. Credentials retain
`permission:evaluate` only, unpinned host-strictest-union, zero-session outage,
and the existing 30-day expiry. A per-user pairing budget limits minting;
compensating own-credential revocation is not blocked by that budget.

The existing installers run in a disposable private HOME before the local
commit. Credentials reach that subprocess on stdin, not argv or environment.
Profiles and private backups are `0600`, newly installed scripts executable,
and existing client-file modes retained. The final commit uses a local owner
lock, per-file atomic replacement, concurrent-change checks, and guarded
compensation if a later write fails. This is not a cross-file filesystem
transaction; interruption or a concurrent external editor can still require
manual reconciliation. Linked, foreign-owned, unsafe-directory and ambiguous
config inputs are refused. Custom runtime directories require an explicit
standard-directory setup invocation; no override is silently repointed.
Windows retains its filesystem's user-profile ACL semantics; POSIX mode checks
in qualification run on POSIX filesystems. The shell bridge requires bash,
curl, jq and Node on PATH.

The setup smoke check calls the real evaluation endpoint without executing a
tool. A no-session outage is reported as needing an active verified MCP session,
never as policy approval. Actual installed-wrapper end-to-end tests use verified
fixture sessions. Existing wrappers strip Write/Edit/NotebookEdit bodies and
send authorization using `curl --config -` stdin. Setup does not change outage
handoff, diagnostics privacy/rotation, policy authority or local hook semantics.
If local setup fails after minting, the CLI attempts to revoke every newly minted
credential; an uncertain cleanup explicitly directs the owner to Console.

Connect's **Pair local hooks** card exposes a token-free setup command and
refreshes public installation metadata while open. Revocation uses the existing
Console API's cookie authentication, CSRF, idempotency and tenant checks. No
credential secret is rendered by this card. Existing Local Hooks management
continues to support explicit pins, rotation and detailed policy setup.

User MCP configuration locations and transport fields (native-client versions
must support remote MCP and OAuth):

| Client | User configuration | Server map / endpoint field |
| --- | --- | --- |
| Claude Code | `~/.claude.json` | `mcpServers`, `type: http`, `url` |
| Cursor | `~/.cursor/mcp.json` | `mcpServers`, `url` |
| VS Code | OS Code/User `mcp.json` | `servers`, `type: http`, `url` |
| Codex | `~/.codex/config.toml` | `mcp_servers`, `url` |
| Gemini CLI | `~/.gemini/settings.json` | `mcpServers`, `httpUrl` |
| Windsurf (legacy Cascade) | `~/.codeium/windsurf/mcp_config.json` | `mcpServers`, `serverUrl` |
| Devin Local | `~/.config/devin/mcp_config.json` (Windows: AppData/Roaming/devin) | `mcpServers`, `url` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `mcpServers`, `serverUrl` |

Devin's dedicated MCP file applies to v3000.3+; older imported configurations
are not rewritten. Its hook identity uses the existing `windsurf` canonical
alias. Platform references: [Devin MCP configuration](https://docs.devin.ai/cli/extensibility/mcp/configuration),
[Antigravity MCP](https://antigravity.google/docs/mcp), and
[Gemini MCP](https://geminicli.com/docs/tools/mcp-server/). These configuration
fixtures do not claim native-client or live-host deployment qualification.
