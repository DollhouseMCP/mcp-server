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
- Shared shell wrappers may normalize server output, but they must not invent undocumented fail-open shapes.
- If a client expects structured JSON, DollhouseMCP should emit that structure explicitly for supported decision paths.
- Windsurf is the exception: its hook contract is exit-code based instead of stdout-JSON based.
- Hook installation assets must point each client to the wrapper script that matches its contract.

## Contract Matrix

| Client | Installed hook script | Permission platform id | Expected hook result |
| --- | --- | --- | --- |
| Claude Code | `pretooluse-dollhouse.sh` | `claude_code` | JSON on stdout: `hookSpecificOutput.hookEventName = "PreToolUse"`, `permissionDecision = "allow" | "deny" | "ask"` |
| Codex | `pretooluse-codex.sh` | `codex` | Allow: exit `0` with zero stdout bytes. Deny: JSON on stdout: `hookSpecificOutput.hookEventName = "PreToolUse"`, `permissionDecision = "deny"`, `permissionDecisionReason` optional |
| Cursor | `pretooluse-cursor.sh` | `cursor` | JSON on stdout: `{ permission: "allow" | "deny" | "ask", reason? }` |
| VS Code / Copilot | `pretooluse-vscode.sh` | `vscode` | JSON on stdout: Claude-compatible `hookSpecificOutput` payload |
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
  "session_id": "optional"
}
```

Client-specific normalization includes:
- VS Code: converts `runTerminalCommand` and related names into `Bash`
- Windsurf: converts `pre_run_command` and `pre_mcp_tool_use` events into standard `tool_name` + `input`
- Codex/Cursor/Gemini wrappers: primarily set the platform id and delegate to the shared shell bridge

## Antigravity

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
  / `input.file_path`, retaining the other file arguments.
- `call_mcp_tool` to its MCP tool name and nested arguments. A separate server
  and tool name become `mcp__<server>__<tool>`; already-qualified names stay intact.
  Both camelCase and snake_case MCP argument keys are supported.
- Unknown tools retain their original name and complete argument object.
- A non-empty `DOLLHOUSE_SESSION_ID` takes precedence over a non-empty
  `conversationId` for `session_id`; when neither is present, `session_id` is omitted.
- `cwd`, `modelName` and `toolCall.id` to working directory, model and tool-use
  identifiers. `lastUserInput` is not forwarded.

The evaluator preserves `ask` for Antigravity. The wrapper also preserves a
valid `force_ask` response; the policy engine currently generates only
allow/deny/ask. Output contains only `decision` and an optional string `reason`.
Missing port discovery, connection refusal, timeout, HTTP failure, outage or
malformed input/response returns exit `0` with `{"decision":"allow"}`. The wrapper
shares port discovery and runtime timeout configuration with the other hooks,
but makes one HTTP attempt capped at five seconds to leave time within the
host's ten-second deadline. Authority `off` also returns explicit allow.
This adapter does not install or change any live settings until explicitly invoked.

## Fail-Open Rules

- Missing permission server port file: allow / no-op
- Connection failure or timeout: allow / no-op
- Malformed server response:
  - JSON-based clients: allow with an explicit valid allow payload for that platform, except Codex `PreToolUse`
  - Codex `PreToolUse`: allow with zero stdout bytes
  - Windsurf: allow with exit `0`
- Legacy Codex bare `{}` allow responses stay empty on stdout because current Codex `PreToolUse` only supports explicit deny/block responses

## Runtime Configuration Bounds

The shared shell configuration helper (`scripts/permission-hook-config.sh`) validates the runtime tuning knobs before any wrapper uses them:

| Variable | Default | Minimum | Maximum | Notes |
| --- | --- | --- | --- | --- |
| `DOLLHOUSE_HOOK_AUTHORITY_CACHE_TTL_SECONDS` | `2` | `0` | `30` | Controls how long hook wrappers reuse the authority-mode cache before rereading `permission-authority.json` |
| `DOLLHOUSE_HOOK_MAX_RETRIES` | `2` | `0` | `5` | Caps transient retry loops for the HTTP permission call |
| `DOLLHOUSE_HOOK_INITIAL_TIMEOUT` | `5` | `1` | `30` | Initial curl timeout in seconds before exponential backoff doubles it |

Invalid or out-of-range values are clamped or reset to safe defaults so local overrides cannot accidentally produce malformed fail-open behavior.

## Platform-Specific Behavior Notes

- Claude Code and VS Code require structured JSON on stdout even when the hook is failing open.
- Codex `PreToolUse` currently supports deny/block only; explicit `permissionDecision: "allow"` and `"ask"` are parsed by Codex but not supported, so DollhouseMCP leaves the allow path as zero stdout bytes.
- Codex allow/no-op tests must assert exact empty stdout, not `trim() === ""`, because even a lone newline is still hook output.
- Cursor and Gemini CLI preserve their native stdout contracts, but still pass through the shared port discovery and HTTP retry logic.
- Windsurf is intentionally different: it never emits a JSON allow/deny envelope. It returns exit code `0` to allow and `2` to block.
- Startup hook asset repair runs sequentially because several hosts share `~/.dollhouse/hooks/pretooluse-dollhouse.sh` and `permission-port-discovery.sh`; concurrent rewrites were flaky on Windows.
- Startup repair results are surfaced through:
  - `get_build_info`
  - `/api/permissions/status`
  - `/api/health`
- Shared hook diagnostics are appended to `~/.dollhouse/run/permission-hook-diagnostics.jsonl`, and the latest record is surfaced through the same runtime health/status endpoints. The JSONL record includes raw input, normalized/emitted response lengths, retry data, and the final stage so silent Codex allow paths are still inspectable.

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
