# Host approvals and local stall alerts

An adapter chooses its path from the event the host exposes. A single session can encounter both kinds of prompt.

| Event | Adapter action | Who can resolve it |
| --- | --- | --- |
| Gatekeeper returns a pending approval ID | Keep the action blocked. Show the owner the authenticated approval detail. | The owner can approve or deny the Gatekeeper request using its permitted scopes. Re-evaluate the original call on retry. |
| A host asks for sandbox access or local confirmation | Send an advisory Companion alert if the operator registered this session. | The operator must inspect the prompt and respond in that host. A notification or reply grants no permission. |

## Shared context

Supply an optional JSON object named `context`. All seven fields are optional. Omit unavailable fields. Omission of the entire object preserves the previous API and push behavior.

| Field | Maximum | Example |
| --- | ---: | --- |
| `session_label` | 96 | Release checks on laptop |
| `host_client` | 64 | claude-code, codex-cli, antigravity-cli or a custom IDE name |
| `workspace` | 128 | payments-service |
| `current_task` | 320 | Run the staging tests before tagging the release. |
| `reason` | 256 | The test runner needs access to the staging API. |
| `impact` | 256 | Approval runs the checks. Denial leaves the release unverified. |
| `recent_step` | 256 | Local tests passed. |

Each value must be a nonblank, single-line string. Limits count UTF-16 code units before trimming and again after NFC normalization and trimming. Control characters, invisible formatting, unpaired surrogates, unknown keys (including `__proto__`, `prototype` and `constructor`), nested objects and arrays are invalid. Malformed context denies a permission prompt or returns HTTP 400 on the hosted hook and ingest routes.

Treat all text as untrusted display data. Render it as plain text and keep the server's policy reason, actual tool, input and risk visible separately. Context never selects a session, changes a scope, contributes to an input hash or authorizes a call. A retry against an existing hosted approval keeps the original context.

Send short summaries. Keep credentials, absolute paths, raw commands and transcripts out of context. The [shared validator](../../src/security/contextEnvelope.ts) replaces a field containing a recognized secret with `[REDACTED]` before recording or returning it. Examples include bearer tokens, labelled API keys, URL credentials, PEM headers and common provider tokens. Detection cannot identify every private string. Use `contextEnvelope.safeParse` in a Node adapter and send only the successful result's `data`. Never log a rejected request.

## Gatekeeper adapters

Install Claude Code or other supported wrappers with [@dollhousemcp/hooks](../../packages/hooks/README.md). The stock wrapper normalizes the host's tool call and does not infer task summaries from transcripts. To supply context, use a host integration that can construct the request below.

* **MCP clients and Claude Code permission prompts** can call `mcp_aql_read` with `operation: "permission_prompt"` and the object below as `params`. The direct permission-prompt protocol accepts the same object without the operation wrapper. Send context alongside `input`. A pending response has `behavior: "deny"` and `approvalRequest.context` when supplied. The owner can fetch the matching [Companion approval](companion-push.md#gatekeeper-approvals). Context stays out of approval pushes.
* **Direct hosted hooks** can POST the same object to `/hooks/v1/evaluate` with the installation credential and the [v1 binding checks](../reference/hook-wire-contract.md#direct-https-api). Use the credential's platform. For native Claude HTTP events, send `hook_event_name: "PreToolUse"` and `tool_input` in place of `input`, with `context` at the top level. Never use a label as a session selector.

```json
{
  "tool_name": "Bash",
  "input": { "command": "npm run test:staging" },
  "context": {
    "host_client": "claude-code",
    "session_label": "Release checks on laptop",
    "workspace": "payments-service",
    "current_task": "Verify the release against staging.",
    "reason": "The tests need network access.",
    "impact": "Denial leaves the staging checks incomplete.",
    "recent_step": "Local tests passed."
  }
}
```

Honor the platform decision even if context suggests a different action. Hosted Codex, Gemini and Windsurf can create a single-use approval for a confirmation held on a verified session. Claude Code, VS Code, Cursor, Antigravity and custom hosted hooks pass `ask` to the host for interactive confirmation. Local `evaluate_permission` also returns a platform decision. A native `ask` alone does not create a remote approval. A host can also pause before any hook runs.

## Opt in to local stall alerts

Use the [core notifier](../../src/services/HostStallNotifier.ts) in the operator's local adapter. Provision a separate [Companion ingest token](companion-push.md#scoped-integration-credentials) scoped to `agent`. Keep it in the adapter's secret store. A hook installation token cannot submit alerts.

The example assumes the operator opted in to one session and the adapter receives a read-only stream of current prompt, progress and exit events for that session.

```js
import { HostStallNotifier } from '@dollhousemcp/mcp-server/dist/services/HostStallNotifier.js'

export async function watchSelectedSession(sessionId, events, ingestToken) {
  const notifier = new HostStallNotifier({
    enabled: true,
    origin: 'https://mcp.dollhousemcp.com',
    ingestToken
  })
  notifier.register(sessionId, {
    session_label: 'Release checks on laptop',
    host_client: 'codex-cli',
    workspace: 'payments-service',
    current_task: 'Run the staging tests.',
    recent_step: 'Local tests passed.'
  })
  try {
    for await (const event of events) {
      if (event.sessionId !== sessionId) continue
      if (event.kind === 'exit') break
      if (event.kind === 'progress') notifier.resumed(sessionId)
      if (event.kind === 'prompt') await notifier.observe(sessionId, event.text)
    }
  } finally {
    notifier.unregister(sessionId)
  }
}
```

Both `enabled: true` and explicit registration are required. Keep IDs local and unique, up to 256 code units. Registration requires a session label and current task. The notifier supplies `reason` and `impact` with the local recovery step. Unregister on exit or opt-out and register again to change tasks. The notifier never enumerates terminals, reads transcripts, writes keystrokes or handles decisions.

Supply only the current prompt. Detection examines up to the last 2,048 code units for English prompts such as “Sandbox access requested”, “Would you like to run this command?” and “Continue? [Y/n]”. Matching is heuristic. The text is discarded. `observe` returns true on ingest acceptance and false for an unrelated, unregistered or repeated prompt. Call `resumed` only after real progress. A failed send throws a generic error. Retry the same observation after backoff to reuse its opaque event ID. Alert delivery must never control whether the host proceeds.

## Companion delivery

Other adapters can [POST an integration event](companion-push.md#send-an-integration-event) using `source: "agent"`, a random `event_id`, `title`, `body` and the same validated `context`. Use the `INTEGRATION_ALERT` category. No approval ID or decision action belongs in a stall notice.

* **Authenticated feed** is the notifier default. The server receives the redacted context over authenticated HTTPS and holds it in recent history for the owning mobile account. APNs gets a generic alert and an opaque alert UUID. Fetch `GET /api/v1/companion/alerts` to read the details. The server can read this mode's content.
* **End-to-end encrypted delivery** requires a producer and device that agree on the inner format. Provide `sealForDevices(notice)` to the notifier. It receives sanitized `{ title, body, context }` and must return the [per-device encrypted payloads](companion-push.md#send-an-encrypted-integration-event) for the enrolled keys. Validate context before encryption and again after decryption. The server cannot redact ciphertext. Keep context entirely inside the encrypted content. The wrapper and recipient entries reject extra fields. A failed or empty encryption result stops delivery without a plaintext retry.
