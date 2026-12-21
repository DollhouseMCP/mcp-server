# Hook wire contract v1

Use this contract to check one proposed tool call **before** executing it. The platform ID is `custom`. The CLI also accepts `generic`. Use a device label to identify the integration during approval (1–120 visible characters, no control or formatting characters).

## Local command wrapper (recommended)

```sh
npx -y @dollhousemcp/hooks setup --platform custom --device-label "Example agent on laptop"
```

Check the code and approve in **Connect → Local Hooks**. Register the printed command in your host. Setup never detects this platform or edits host configuration. You need Node.js, Bash, jq and curl. The wrapper lives at `~/.dollhouse/hooks/pretooluse-custom.sh`. It reads `hook-config-custom.json` (0600) in `~/.dollhouse/run/` (0700). If you set `DOLLHOUSE_RUN_DIR`, use the same directory at runtime. One run directory holds one custom installation.

The default hosted policy requires a live, verified MCP connection for this account whose client name resolves to `custom` (use `custom` or `generic`). Unpinned sessions use the strictest applicable result. To work without a session, explicitly select a fallback element during manual token setup. An unavailable session or a disconnected pin cannot grant permission.

### Standard input

Start one process per call and close stdin after writing one UTF-8 JSON object. This smoke test checks a proposed command without running it.

```sh
printf '%s\n' '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"pwd"}}' | "$HOME/.dollhouse/hooks/pretooluse-custom.sh"
```

| Field | Value |
| --- | --- |
| `hook_event_name` | Optional. Use `PreToolUse`. The parser also recognizes `hookEventName`, `agent_action_name`, `event_name`, `eventName` and `event`. |
| `tool_name` | Required nonblank string, up to 200 characters. Supply exactly one of `tool_name`, `toolName`, `tool` or `name`. Use standard case-sensitive names such as `Bash`, `Read`, `Write` or `Edit`. |
| `tool_input` | Required JSON object. Supply exactly one of `tool_input`, `toolInput`, `toolArgs` or `input`. Use `{}` for a call without arguments. |
| `cwd`, `model`, `turn_id`, `tool_use_id`, `transcript_path` | Optional nonblank strings. `turnId`, `toolUseId` and `transcriptPath` also work. The wrapper forwards the path only. |

Keep controls, formatting characters and line separators out of names and metadata. The wrapper discards caller-supplied session IDs and sets `platform` itself.

Before sending `Write`, `Edit`, `MultiEdit` or `NotebookEdit`, [the input filter](../../scripts/permission-hook-input.jq) removes `content`, `old_string`, `new_string`, `new_source` and their supported alternate spellings. It also removes those four keys from objects in `edits`. File paths, shell commands, remaining arguments and optional metadata can leave the machine. Unknown tools receive no field-specific minimization. Remove unrelated secrets at the source.

### Standard output

Read one JSON object on stdout. [The response filter](../../scripts/permission-hook-response.jq) checks the installation binding and emits only these fields. An absent reason becomes an empty string.

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "ask",
    "permissionDecisionReason": "Confirm this action."
  }
}
```

* **allow** permits only the submitted call, subject to stricter host rules.
* **deny** blocks the call.
* **ask** requires explicit human approval for that call. Block if the host cannot prompt.

Exit status zero alone never authorizes a call. The custom wrapper returns `deny` on a malformed event or reply, failed authentication, revoked profile, binding mismatch or outage, including for reads. Treat nonzero exit, timeout, missing output, invalid JSON, an unexpected event or an unknown decision as denial. Render reasons as text.

## Direct HTTPS API

Use **Connect → Local Hooks → Advanced → Manual token setup** to issue a custom installation. Store its token and installation UUID together in private storage. The token grants only `permission:evaluate`. Keep it out of arguments, shell history, logs, repositories and browser code.

Send a single `POST /hooks/v1/evaluate` to the issued origin over HTTPS. Verify the certificate chain and hostname. Never follow redirects with the token. Set `Content-Type: application/json` and `Authorization: Bearer <installation-token>` in the HTTP client. The JSON body limit is 256 KiB.

```json
{"platform":"custom","tool_name":"Bash","input":{"command":"pwd"}}
```

Send `tool_name` and an object named `input`. Perform the same minimization yourself. If omitted, `platform` comes from the credential. If present it must match exactly. The optional wrapper metadata is accepted as context and cannot select a policy session. Omit session selectors from the body, query and headers. The native Claude HTTP `tool_input` envelope is a separate protocol.

Accept only HTTP 200 with a valid v1 binding and a standard decision.

```json
{
  "_dollhouseHook": {
    "version": 1,
    "installationId": "97e45e36-08de-4e97-b910-4d9d3bed2781"
  },
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow"
  }
}
```

Match `_dollhouseHook.installationId` exactly to the locally stored UUID. The HTTPS response may omit the string `permissionDecisionReason`. Apply the same decision rules as the wrapper.

Use a 2-second connect timeout and a 5-second total request timeout to match the wrapper defaults. The hosted wrapper makes one attempt and pauses probes for 20 seconds after DNS or connection failures. Block on any transport error, invalid or unbound response, or outage such as `{"status":"outage","code":"session_unavailable","reason":"…"}`. HTTP 400 indicates an invalid request or required HTTPS, 429 indicates throttling and 503 includes invalid, expired or revoked credentials and unavailable policy sessions. Resolve the cause before requesting a fresh decision.

Review redacted decisions in **Connect → Local Hooks**. Administrators can filter **Audit → Approvals** by source `hook:custom`. Revoking an installation prevents further evaluation with its token. CLI status checks local files only.
