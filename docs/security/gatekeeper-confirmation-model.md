# Gatekeeper confirmations and element policies

**Deny the operation you need to block.** A rule such as `deny: [confirm_operation]` blocks direct requests to record confirmations. An ordinary MCP-AQL call can still change state because the dispatcher handles its own automatic confirmations.

## The confirmation flow

1. The server resolves the requested operation to its canonical name and checks its route. In Single mode the server selects the logical route behind `mcp_aql`. In CRUDE mode a mismatched endpoint fails. Audit records retain the spelling the caller used.
2. With Gatekeeper and element policies enabled, a matching deny from any active element wins. A blocking element type restriction also prevents dispatch. Otherwise an element confirmation takes priority over an eligible allow, followed by the operation default. An allow entry can change a default only for an operation that permits elevation. Omitting an operation from `allow` leaves its other rules in effect.
3. For ordinary operations, Gatekeeper checks any saved confirmation. If a confirmation is still pending, the dispatcher logs the decision and supplies it for this call only. This requires no human response and saves no approval for later calls.
4. The handler still applies its own checks. For example, an integration write normally needs approval bound to that specific request. An ordinary confirmation cannot substitute for it. See [integration approvals](../guides/migration-from-legacy-tools.md#6-check-integration-changes).

The default level is `AUTO_APPROVE` for READ, `CONFIRM_SESSION` for CREATE and `CONFIRM_SINGLE_USE` for UPDATE, DELETE and EXECUTE. Some operations override these defaults. A saved session confirmation may cover other arguments, while a single-use confirmation is consumed by one matching attempt. Neither defeats an operation deny. See [the enforcement pipeline](architecture.md#12-enforcement-pipeline).

## Element policy controls

Use exact canonical operation names in `allow`, `confirm` and `deny`. For example, denying `open_setup` covers its alias `open_installer`. Operation lists use literal membership. Wildcards belong in tool patterns under `externalRestrictions`, which require a description.

```yaml
gatekeeper:
  allow: [list_elements, get_element]
  confirm: [edit_element]
  deny: [delete_element, execute_agent, dollhouse_config]
  externalRestrictions:
    description: Ask before editor writes and block shell removal
    confirmPatterns: ["Edit:*", "Write:*"]
    denyPatterns: ["Bash:rm *"]
```

With this element active, a listing can proceed and deletion is refused. The configuration deny also blocks configuration reads. An ordinary edit can still proceed automatically. A client running the permission hook can separately prompt for its own Edit or Write tool. Check that the client actually runs the hook before relying on its rules.

## Explicit confirmation and recovery

A client can call `confirm_operation` to record a confirmation. This infrastructure operation skips ordinary element checks at dispatch so the confirmation handler can apply its own checks, including an explicit deny on `confirm_operation`. Such a deny also prevents the one-time local policy override for eligible listing and search calls. Existing approvals remain in place. Authorized deactivation and verified deadlock recovery remain possible. See [blocking explicit confirmation](architecture.md#15-blocking-explicit-confirmation).

## Requiring human review

In a bridge or client, require human approval before forwarding sensitive requests. Bind the decision to the actual operation and arguments. Treat a client's session-wide tool approval as covering everything routed through the tool. Even `mcp_aql_read` carries activation and configuration writes, and `mcp_aql` can also delete elements.

For listing-only access, use a default-deny client policy that validates the endpoint, operation and parameters. Reject batches and ambiguous envelopes unless the client validates every operation. Test both a permitted listing and a forbidden mutation. See the [worked migration example](../guides/migration-from-legacy-tools.md#worked-example-for-a-listing-only-client) and [scoped recovery rules](architecture.md#66-gatekeeper-essential-operations).
