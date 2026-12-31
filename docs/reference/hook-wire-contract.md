# Hook wire contract v1

Use this contract to check one proposed tool call **before** executing it. The platform ID is `custom`. The CLI also accepts `generic`. Use a device label to identify the integration during approval (1–120 visible characters, no control or formatting characters).

## Local command wrapper (recommended)

```sh
npx -y @dollhousemcp/hooks setup --platform custom --device-label "Example agent on laptop"
```

Check the code and approve in **Connect → Local Hooks**. Register the printed command in your host. Setup never detects this platform or edits host configuration. You need Node.js, Bash, jq and curl. The wrapper at `~/.dollhouse/hooks/pretooluse-custom.sh` reads `hook-config-custom.json` from `~/.dollhouse/run/`. If you set `DOLLHOUSE_RUN_DIR`, use the same directory at runtime. One run directory holds one custom installation.

On Unix, setup uses `0700` when creating the run directory. An existing `0755` directory is accepted if you own it and neither group nor others can write to it. The token profile must be a regular file with one link, owned by you and set to exactly `0600`. The reader checks ownership and opens it without following symlinks.

The default hosted policy requires a live, verified MCP connection for this account. The MCP client names `custom` and `generic` both resolve to the `custom` platform after trimming and case normalization. Other names do not automatically qualify. If several unpinned sessions match, the strictest applicable result wins. To work without a session, explicitly select a fallback element during manual token setup. An unavailable session or a disconnected pin cannot grant permission.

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
| `cwd`, `model`, `turn_id`, `tool_use_id`, `transcript_path` | Optional nonblank strings. `turnId`, `toolUseId` and `transcriptPath` also work. The wrapper forwards the transcript path and leaves transcript contents on the device. |

Static Bash rules match the exact tool name `Bash`. If your host calls its shell tool `bash` or `shell`, map it to `Bash` with a `command` argument or add an explicit rule for that name. Otherwise the call follows the unknown-tool path.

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

See [host approvals and local stall alerts](../guides/host-context-and-stalls.md) for the optional top-level `context` object, platform-specific handling of confirmations and the opt-in Companion adapter.

Use **Connect → Local Hooks → Advanced → Manual token setup** to issue a custom installation. Store its token and installation UUID together in private storage. The token grants only `permission:evaluate`. Keep it out of arguments, shell history, logs, repositories and browser code.

Send a single `POST /hooks/v1/evaluate` to the issued origin over HTTPS. Verify the certificate chain and hostname. Never follow redirects with the token. Set `Content-Type: application/json` and `Authorization: Bearer <installation-token>` in the HTTP client. The JSON body limit is 256 KiB.

```json
{"platform":"custom","tool_name":"Bash","input":{"command":"pwd"}}
```

Send `tool_name` and an object named `input`. Perform the same minimization yourself. The hosted route uses these two fields for evaluation. If omitted, `platform` comes from the credential. If present it must match exactly. For a custom installation send `custom`, even when the MCP client name is `generic`.

| Custom request fields | Hosted behavior |
| --- | --- |
| Top-level `cwd`, `model`, `turn_id`, `tool_use_id`, `transcript_path` | The wrapper validates and forwards these optional strings. The route accepts them and ignores them for policy and session selection. Omit them from direct calls to keep them local. |
| `model_integrity` | Ignored for custom installations. Only Claude Code credentials support these reports. |
| `session_id`, `sessionId` | Rejected in the body or query. Omit session headers too. The server selects verified sessions for the account and platform bound to the credential. |

The native Claude HTTP `tool_input` envelope is a separate protocol. Accept only HTTP 200 with a valid v1 binding and a standard decision. The example below uses a synthetic installation UUID.

```json
{
  "_dollhouseHook": {
    "version": 1,
    "installationId": "00000000-0000-4000-8000-000000000001"
  },
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow"
  }
}
```

Match `_dollhouseHook.installationId` exactly to the locally stored UUID. The HTTPS response may omit the string `permissionDecisionReason`. Apply the same decision rules as the wrapper.

Use a 2-second connect timeout and a 5-second total request timeout to match the wrapper defaults. The hosted wrapper makes one attempt and pauses probes for 20 seconds after DNS or connection failures. Block on any transport error, invalid or unbound response, or outage such as `{"status":"outage","code":"session_unavailable","reason":"…"}`. HTTP 400 indicates an invalid request or required HTTPS, 429 indicates throttling and 503 includes invalid, expired or revoked credentials and unavailable policy sessions. Resolve the cause before requesting a fresh decision.

Review your account’s latest 100 decisions in **Connect → Local Hooks**. Elevated administrators with `console:admin:audit` can view approval metadata across accounts and platforms in **Audit → Approvals**. Filter by source `hook:custom` to see custom decisions.

The account’s plan sets the retention window, bounded to 1–90 days. Without a plan it defaults to 90 days. Cleanup runs hourly by default and removes up to 5,000 expired hook decisions per run in batches of 500. Locked rows and any backlog can remain until later runs. Revoking an installation prevents further evaluation with its token. CLI status checks local files only.

## Optional Claude Code model integrity reports

The Claude Code command wrapper can add this field alongside `input` on both local and hosted evaluations. Native hosted Claude requests may also include it alongside `tool_input`. Direct clients must omit it when there are no new anomalies.

```json
{
  "model_integrity": {
    "provider": "anthropic",
    "reqs": 42,
    "anomalies": ["cache_wipe", "metadata_drift.arm"]
  }
}
```

Both servers accept exactly three fields and at most 512 bytes of compact JSON. The provider enum reserves `openai` and `unknown` alongside `anthropic`. Only Claude Code collects telemetry today. `reqs` is an integer from 0 through 10,000,000. The nonempty array contains unique keys from this list.

* `cache_wipe` marks a full rebuild of at least 80% of the preceding context (at least 50,000 tokens) in under 50 minutes, excluding compaction and known expiry.
* `ttft_cliff` requires four consecutive warm hits. Each needs at least 20,000 cache reads, fewer than 20,000 creations and at least 50 ms to first thinking. A spike is at least 2,800 ms at 500,000 or more context tokens, or both 2.5 times and 1,500 ms above the earlier sub-500,000 median.
* `thinking_collapse` and `thinking_tps_shift` compare rolling 20-request samples with opening depth, skip rate and decode speed. These are indicators for investigation. They cannot prove model substitution.
* `metadata_drift.` followed by `model`, `requested`, `arm`, `route`, `betas`, `epoch`, `signature`, `speed`, `tier`, `geo` or `fallback` identifies the changed or atypical field.

An invalid report within the normal request body limit is ignored. Reports are client observations and never enter session selection, policy checks, tool hashes or approval consumption. A valid report adds a top-level `systemMessage` to a decision. Follow the original `hookSpecificOutput.permissionDecision` exactly. Local diagnostics use stage `model_integrity` and replace the dot in each key with an underscore. Hosted decisions store the report in nullable JSONB, visible in **Connect → Local Hooks** and **Audit → Approvals**. The existing audit chain status is independent.

### Collection and flush timing

The live file-checkpoint collector requires POSIX ownership and permission checks. It uses the host session ID to derive a private checkpoint filename. It never forwards that ID, transcript content, signatures, experiment arms or request identifiers in the report. Existing wrapper metadata and policy input follow the separate rules above. Only the local audit command shows a masked arm. Checkpoints use a 0700 directory and atomic 0600 files under `~/.dollhouse/state/model-integrity/` or `DOLLHOUSE_INTEGRITY_STATE_DIR`. Route credentials and tool block IDs are hashed before storage. Offline audits and report validation also work on Windows.

In a read-only sample of 24 local Claude Code transcripts and the hook diagnostic log, 64 tool blocks with usage had a single same-tool diagnostic within two seconds. The usage timestamp preceded the diagnostic in 59 matches and followed it in 5. Diagnostics are recorded at completion and have no shared request ID. This shows current-turn timestamps are common, but cannot establish when the bytes became readable at hook entry. Do not assume a guaranteed flush order.

The collector accepts both zero-turn and one-turn lag. It correlates request references across calls, counts repeated assistant blocks once and retries an incomplete line at its original byte offset. First-thinking latency is estimated from the thinking block timestamp minus the request timestamp and thinking duration. Missing samples are never treated as zero thinking. Live reads advance by at most 64 KiB or 32 lines per call and skip oversized records through their newline. The wrapper overlaps collection with credential loading and starts a 3 ms timer afterward. Slow I/O can defer a warning to a later hook. Timers depend on event-loop scheduling. A busy session, missing file or telemetry failure leaves permission evaluation intact.
