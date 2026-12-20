# Gatekeeper Confirmation & Sandbox Model

## The confirmation flow

Gatekeeper evaluates each request against active policies. A denial blocks the operation even if a confirmation exists. In ordinary MCP-AQL dispatch, the handler automatically confirms a pending decision for that dispatch alone. It does not save a reusable grant or wait for a second call.

Clients can also call `confirm_operation` explicitly. That handler checks the target policy and can record a session grant or an approval for one exact action. A single-use approval is consumed once across all spellings of the operation.

## Permission Levels

Every operation has a default permission level:

| Level | Behavior | Operations |
|---|---|---|
| **AUTO_APPROVE** | No confirmation needed | All reads, search, list, activate, deactivate, introspect |
| **CONFIRM_SESSION** | An explicit grant is reusable within its session and scope. Automatic confirmation covers one dispatch. | create, import, install, submit, sync, auth setup |
| **CONFIRM_SINGLE_USE** | Fresh confirmation required every time | edit, delete, clear, execute_agent, abort |
| **DENY** | Hard-blocked, cannot be confirmed | (none by default — elements can add) |

## Element Policy Controls

Active elements (personas, skills, agents, ensembles) can declare gatekeeper policies that modify these defaults:

```yaml
gatekeeper:
  # Internal operations (MCP-AQL layer)
  allow:
    - list_elements
    - search_elements
    - get_element
  confirm:
    - edit_element
    - execute_agent
  deny:
    - delete_element

  # External tool calls (CLI layer)
  externalRestrictions:
    description: "Review edits and pushes"
    allowPatterns:
      - "Read:*"
      - "Glob:*"
      - "Grep:*"
      - "Edit:*"
      - "Write:*"
      - "Bash:git push*"
    confirmPatterns:
      - "Edit:*"
      - "Write:*"
      - "Bash:git push*"
    denyPatterns:
      - "Bash:rm *"
      - "WebSearch:*"
```

Operation lists match exact names only. An alias names the same operation as its canonical spelling. Only external tool patterns support wildcards. Internal operations follow **element deny > element confirm > element allow > route default**.

For external tools, explicit denials, scope restrictions and required allowlist misses take priority over confirmation. When any active element defines a nonempty allowlist, a tool must match at least one allow pattern across the active elements. A confirmation pattern requires review and cannot add a tool to the allowlist. The narrowly scoped session recovery operations retain their separate checks.

The server checks MCP operations during dispatch. A client can also call the permission hook to evaluate external tool use against active elements. Dispatching an MCP operation does not by itself invoke that client hook. Integration requests also have their own server-side policy checks.

### Choose the Right Policy Surface

Use the two policy surfaces differently:

- `gatekeeper.allow / confirm / deny`
  - For Dollhouse / MCP-AQL operation names such as `list_elements`, `edit_element`, `delete_element`, or `execute_agent`
- `gatekeeper.externalRestrictions.allowPatterns / confirmPatterns / denyPatterns`
  - For external tool or hook patterns such as `Read:*`, `Edit:*`, `Write:*`, `Bash:git status*`, or `Bash:rm *`

`externalRestrictions` must stay nested under `gatekeeper`, and it must include a non-empty `description`.

### Directly Usable Profiles

#### Analyst with selected operations blocked

```yaml
gatekeeper:
  allow:
    - list_elements
    - search_elements
    - get_element
    - browse_collection
    - query_elements
  deny:
    - create_element
    - edit_element
    - delete_element
    - execute_agent
  externalRestrictions:
    description: "Read-only shell and tool usage"
    allowPatterns:
      - "Read:*"
      - "Glob:*"
      - "Grep:*"
    denyPatterns:
      - "Edit:*"
      - "Write:*"
      - "Bash:*"
      - "WebSearch:*"
```

#### Confirm writes, deny destructive shell commands

```yaml
gatekeeper:
  allow:
    - list_elements
    - search_elements
    - get_element
  confirm:
    - create_element
    - edit_element
  deny:
    - delete_element
  externalRestrictions:
    description: "Confirm writes, block high-risk external actions"
    allowPatterns:
      - "Read:*"
      - "Glob:*"
      - "Grep:*"
      - "Edit:*"
      - "Write:*"
      - "Bash:git push*"
    confirmPatterns:
      - "Edit:*"
      - "Write:*"
      - "Bash:git push*"
    denyPatterns:
      - "Bash:rm *"
      - "Bash:sudo *"
      - "WebFetch:*"
```

## The Sandbox Model

### Denying explicit confirmation

`deny: [confirm_operation]` blocks explicit confirmation requests, including those from bridges. It does not revoke earlier approvals, stop automatic confirmation of ordinary pending calls, or make a session read-only. To prevent an action, deny the operation itself. An operation absent from the lists keeps its default policy.

### Denying specific operations

Denying specific operations creates targeted restrictions:

```yaml
gatekeeper:
  deny:
    - execute_agent     # Cannot run agents
    - delete_element    # Blocks deletion through this operation
```

`confirm_operation` cannot override a deny. The operation is hard-blocked regardless of confirmation state. The element must be deactivated or edited to restore access.

### Advisory: `confirm: ['confirm_operation']`

When an active element has `confirm: ['confirm_operation']`, confirmations still work but the response includes an advisory message: *"Note: persona 'careful-reviewer' requests additional scrutiny for confirmations."*

This surfaces the element author's intent for human awareness without blocking the flow.

## Client and bridge approvals

A client that needs a human decision must obtain it before sending the operation. A bridge that uses explicit confirmation must handle a refusal and check the target operation separately. Allowing a tool for the session may remove client prompts for every operation on it.

## Implementation Details

### Two Related Operation Sets

**UNGATABLE_OPERATIONS**: Operations that must never appear in element policies. Pure internal plumbing — `verify_challenge`, `approve_cli_permission`, `permission_prompt`. Stripped from all policy lists during sanitization.

**GATEKEEPER_INFRA_OPERATIONS**: Superset of UNGATABLE_OPERATIONS plus `confirm_operation`. Operations that skip Layer 2 (element policy evaluation) in the primary enforcement path. `confirm_operation` is in this set because its element policies are enforced through a separate code path in the confirm handler, not through the normal `enforce()` flow.

### canBeElevated: false

Some operations have `canBeElevated: false` in their route policy, meaning element `allow` lists cannot elevate them to AUTO_APPROVE. This includes:
- `execute_agent` — always CONFIRM_SINGLE_USE
- `delete_element` — always CONFIRM_SINGLE_USE
- `clear` — always CONFIRM_SINGLE_USE
- `clear_github_auth`, `abort_execution` and `resume_from_handoff` — CONFIRM_SINGLE_USE
- `release_deadlock`, `request_blocked_agent_reset`, `request_policy_override`, `permission_prompt` and `approve_cli_permission` — AUTO_APPROVE

This is a server-side invariant that element authors cannot override.

### Parallel Enforcement

| Layer | Internal (MCP-AQL) | External (CLI tools) |
|---|---|---|
| **Policy source** | `gatekeeper.allow/confirm/deny` | `gatekeeper.externalRestrictions.allowPatterns/confirmPatterns/denyPatterns` |
| **Enforcement** | `Gatekeeper.enforce()` | `ToolClassification.evaluateCliToolPolicy()` |
| **Priority** | deny > confirm > allow > route default | deny, scope and allowlist checks before confirmation |
| **Scope** | All active elements evaluated | All active elements evaluated |
| **Export** | Via MCP-AQL introspection | Via `PolicyExportService` to bridge imports |

An element can define both kinds of policy. External tool checks depend on the client invoking the hook.
