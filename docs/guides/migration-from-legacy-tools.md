# Upgrading from Discrete Mode and the Legacy Configuration Tools

**Last Updated:** December 19, 2026
**Legacy configuration tools:** deprecated in v1.9.x, removed in v2.0.0

This page covers two removals.

Discrete mode, which exposed one tool per operation, has been removed. You selected it with `MCP_INTERFACE_MODE=discrete`. The server refuses to start with that setting because old tool permissions may stop matching. In MCP-AQL you send `{ operation, params }` to an endpoint tool. In CRUDE mode, the default, there are five endpoint tools named for create, read, update, delete and execute. In single mode there is one tool, `mcp_aql`. You choose between the two with `MCP_AQL_ENDPOINT_MODE`.

The legacy configuration tools, such as `set_user_identity` and `configure_indicator`, were replaced by the `dollhouse_config` operation (or `portfolio_config` for collection submission). They are covered in [Legacy configuration tools](#legacy-configuration-tools).

> **Check your permission rules before you restart your client.** A rule that names an individual Dollhouse tool, such as `delete_element`, no longer matches. It can stop protecting you. [Step 3](#3-review-permission-rules-and-allowlists) shows what to check.

You need to act on the first removal if any of these is true:

- Your client configuration contains `MCP_INTERFACE_MODE=discrete`.
- Your client has permission rules that name individual Dollhouse tools.
- Your agents or elements restrict tools.
- Your scripts or prompts call Dollhouse tools by name.

The steps below cover each case. Step 3 is the one that can leave you less protected, so do it before you restart.

---

## Upgrading from discrete mode

### 1. Remove the discrete mode setting

Review and migrate permissions in step 3 before removing `MCP_INTERFACE_MODE=discrete` or `MCP_AQL_MODE=discrete` from your client configuration.

To choose between five endpoint tools and one, set `MCP_AQL_ENDPOINT_MODE` to `crude` (the default) or `single`. If you set `MCP_AQL_MODE`, replace it with `MCP_AQL_ENDPOINT_MODE`. Other values of the retired settings produce a startup warning.

### 2. Update requests that use removed tool names

In CRUDE mode, send each request to the endpoint tool listed in the table below. In single mode, send every request to `mcp_aql` with the same `operation` and `params`. For example, this request goes to `mcp_aql_read`:

```json
{ "operation": "list_elements", "params": { "element_type": "persona" } }
```

In most rows, the parameters move into a nested `params` object, and their names can differ from the old flat arguments. A call with no arguments needs no `params`. Where the Notes column is empty, the operation keeps its old name. The integration operations are available only when integrations are configured. To see the parameters of one operation, send an `introspect` request that names it:

```json
{ "operation": "introspect", "params": { "query": "operations", "name": "create_element" } }
```

Your client may add a prefix to the tool name: `mcp__`, the server name from your client configuration, and `__`. For a server named `DollhouseMCP`, the read endpoint appears as `mcp__DollhouseMCP__mcp_aql_read`. This page writes the server name as `<server>`. DollhouseMCP recognizes `dollhousemcp` and `DollhouseMCP`. If your client uses a different name, see `DOLLHOUSE_MCP_SERVER_NAME` in the [environment variable guide](environment-variables.md).

| Removed tool | Endpoint (CRUDE mode) | `operation` | Notes |
|---|---|---|---|
| `list_elements`, `get_element_details`, `get_active_elements`, `activate_element`, `deactivate_element`, `validate_element` | `mcp_aql_read` | same name | |
| `render_template` | `mcp_aql_read` | `render` | Renamed |
| `create_element` | `mcp_aql_create` | `create_element` | |
| `edit_element` | `mcp_aql_update` | `edit_element` | |
| `delete_element` | `mcp_aql_delete` | `delete_element` | |
| `execute_agent` | `mcp_aql_execute` | `execute_agent` | |
| `record_agent_step` | `mcp_aql_create` | `record_execution_step` | Renamed |
| `complete_agent_goal` | `mcp_aql_execute` | `complete_execution` | Renamed |
| `get_agent_state` | `mcp_aql_read` | `get_execution_state` | Renamed |
| `continue_agent_execution` | `mcp_aql_execute` | `continue_execution` | Renamed. To resume an agent, send the goal's original parameter values in `params.parameters` |
| `reload_elements` | none | none | Removed. Use `list_elements` or `get_element` to read the current state |
| `browse_collection`, `search_collection`, `search_collection_enhanced`, `get_collection_content`, `get_collection_cache_health` | `mcp_aql_read` | same name | |
| `install_collection_content`, `submit_collection_content` | `mcp_aql_create` | same name | |
| `portfolio_status`, `portfolio_config`, `search_portfolio`, `search_all` | `mcp_aql_read` | same name | |
| `init_portfolio`, `sync_portfolio`, `portfolio_element_manager` | `mcp_aql_create` | same name | |
| `setup_github_auth`, `configure_oauth` | `mcp_aql_create` | same name | |
| `check_github_auth`, `oauth_helper_status` | `mcp_aql_read` | same name | |
| `clear_github_auth` | `mcp_aql_delete` | `clear_github_auth` | |
| `dollhouse_config`, `get_build_info` | `mcp_aql_read` | same name | |
| `find_similar_elements`, `get_element_relationships`, `search_by_verb`, `get_relationship_stats` | `mcp_aql_read` | same name | |
| `import_persona` | `mcp_aql_create` | `import_persona` | `export_persona` and `export_all_personas` were already unregistered |
| `integration_request` | `mcp_aql_execute` | `integration_request` | |
| `list_operations` | `mcp_aql_read` | `list_integration_operations` | Renamed |
| `describe_operation` | `mcp_aql_read` | `describe_integration_operation` | Renamed |
| `ingest_openapi_spec` | `mcp_aql_create` and `mcp_aql_update` | `create_integration_spec` and `update_integration_spec` | Split into separate create and update operations. See [step 6](#6-check-integration-changes) |
| `regenerate_integration_skill` | `mcp_aql_create` and `mcp_aql_update` | `create_integration_skill` and `update_integration_skill` | See [step 6](#6-check-integration-changes) |

### 3. Review permission rules and allowlists

If you used discrete mode, you may have relied on permission rules that name individual tools. Those rules can stop protecting you.

Three terms matter here. The **Gatekeeper** is the part of the server that checks each operation against its policies before it runs. A **permission hook** is a check your client runs before it calls a tool. With the Dollhouse permission hook installed, it asks DollhouseMCP to evaluate the tool name and input against the `externalRestrictions` of the active elements. A **saved approval** is a recorded approval that can cover a later call.

#### What to do

1. List every client rule, hook rule and element pattern that names an individual Dollhouse tool. Keep your existing restrictions in place until you have reviewed and tested their replacements.
2. Where a person must approve an action, keep that approval in the client or hook, matched on the tool names below. It then approves or pauses a whole endpoint (every operation, in single mode), not one operation.
3. To block one operation outright, list its name in `gatekeeper.deny`, for example `gatekeeper: { deny: ["delete_element"] }`. Do not rely on `gatekeeper.confirm` as a human approval.
4. Test the result in the endpoint mode you use. Send one request you expect to be allowed and one you expect to be refused.

#### Worked example for a listing-only client

Suppose the client allowed `list_elements` and denied `activate_element`, `dollhouse_config` and `delete_element`. Keep a default-deny client rule. Permit only a single request with `operation: "list_elements"` and the expected element type. Reject batches, alternate envelopes and extra fields. Match the exact server name and tool in the client hook.

| Mode | Only eligible tool | Calls to refuse |
| --- | --- | --- |
| CRUDE | `mcp__dollhousemcp__mcp_aql_read` | Activation and configuration writes on this tool, plus the entire delete endpoint |
| Single | `mcp__dollhousemcp__mcp_aql` | Activation, configuration writes and deletion on the same tool |

If the client can only match tool names, keep its prompt or refusal in place. A whole-tool allow would grant more access. As a second check, put this policy on the active guard element with Gatekeeper and element policies enabled.

```yaml
gatekeeper:
  deny: [activate_element, dollhouse_config, delete_element]
```

An operation deny covers every action, including configuration reads. To allow only `get`, use a trusted input-aware hook that checks `params.action` and rejects all other actions before relaxing that deny. A Gatekeeper `allow` entry does not restrict other operations. Verify listing succeeds and activation, `dollhouse_config` with `action: "set"`, and deletion fail in a disposable portfolio.

The server rejects recognizable removed tool names in element external restrictions at activation and restore. Review wildcard patterns, custom aliases and client settings separately. The server cannot inspect every host rule.

#### What stops matching

A client rule, or an element's `denyPatterns` or `confirmPatterns`, that blocked or paused a tool such as `mcp__<server>__delete_element` no longer matches. The same action now arrives as `mcp__<server>__mcp_aql_delete`, or as `mcp__<server>__mcp_aql` in single mode. Rules that match the new tool names still apply, and so do the server's own checks.

For integrations, review three separate checks before replacing a rule.

- **Operation policy.** If an entry in `gatekeeper.deny` names exactly `mcp__dollhousemcp__integration_request` or `mcp__DollhouseMCP__integration_request` and the intent is to block every Dollhouse integration request, use `gatekeeper.deny: [integration_request]`. The same naming rule applies to operation-level `allow` and `confirm`. An operation allow cannot replace an external allowlist.
- **Endpoint permission.** Check the client's server identity and the physical tool, `mcp_aql_execute` or `mcp_aql`. A tool rule covers other operations on that endpoint. Inspect custom names, third-party names such as `mcp__other__integration_request`, and wildcards such as `mcp__*` manually. Keep unrelated restrictions in place.
- **Inner request policy.** Keep scoped patterns in `gatekeeper.externalRestrictions`. To block writes while leaving reads subject to their existing checks, use `denyPatterns: ["integration_request:write"]` with a nonempty description. Check the server, provider, method and path before changing a prefixed rule. Removing a scope can change which requests match.

Gatekeeper rules that name an operation are different. A rule such as `gatekeeper.deny: ['delete_element']` matches the operation inside the request, so it still works through either endpoint mode. A client rule on a tool name sees only the tool, so it covers the whole endpoint. A permission hook can also look at the input.

#### What the server does by default

A matching `gatekeeper.deny` blocks the operation. A few infrastructure operations, such as verification and recovery, skip ordinary element rules.

By default the server does not ask anyone to approve a create, update, delete or execute call. It supplies the confirmation itself, lets the call through, and saves nothing for later calls. A few operations have their own setting. Operations that an element lists in `gatekeeper.confirm` behave the same way, so for an ordinary call a `confirm` entry and an `allow` entry look alike to the caller. Only the server's logs show the difference. Integration requests are the exception: a `confirm` rule on an integration request requires approval of that exact request.

Read operations, including `activate_element` and `deactivate_element`, need no confirmation.

The server's other checks and your client's own prompts still apply, such as a blocked agent, a required verification and the separate approval for integration writes. Because `confirm_operation` is approved automatically, a recorded confirmation does not show that a person agreed.

Two settings change this behavior, and neither turns off every check. `DOLLHOUSE_GATEKEEPER_ENABLED=false` keeps the check that each request goes to the right endpoint and skips the rest of the Gatekeeper's operation checks. `DOLLHOUSE_GATEKEEPER_ELEMENT_POLICY_OVERRIDES=false` skips the policies of active elements, including their denies and scope restrictions. It keeps the operation defaults and any saved confirmations. With either setting, the server's other safeguards still run, including the separate integration approvals.

#### Tool names your client shows

In CRUDE mode, your client shows five tools, for example `mcp__<server>__mcp_aql_read`. In single mode it shows one tool, `mcp__<server>__mcp_aql`, which carries every operation. A pattern written as `mcp_aql_*` does not match the single tool.

Pre-approving a tool in your client covers every operation that tool routes. Even `mcp_aql_read` carries operations that change session or configuration state: `activate_element`, `deactivate_element`, and `dollhouse_config` with `set`, `delete`, `reset` or `import`. The other four endpoints and `mcp_aql` carry operations that create, edit, delete and execute. Do not replace one old read-only rule with a rule that covers a whole endpoint, such as `mcp_aql_*`, or the single tool `mcp_aql`. Before you pre-approve an endpoint, review every operation it carries. Set DollhouseMCP's own Gatekeeper policies separately.

#### Allowlists

An active element can supply `externalRestrictions.allowPatterns`. If any allowlist is active and no pattern matches the tool name, the permission hook refuses the call, unless an earlier rule or an exemption decides it first. Patterns from all active elements are combined. An allowlist that names only removed tools, with no other matching pattern, therefore refuses calls to the new tool names.

Keep the allowlist and add only the tool names you need: the specific endpoint names in CRUDE mode, or `mcp__<server>__mcp_aql` in single mode, which admits every operation. A match passes only the allowlist check. Every other check still applies. Afterward, test one call you intend to allow and one you intend to refuse.

If an allowlist blocks the calls you need in order to remove it, the server has a narrow exception, described under [scoped recovery](../security/architecture.md#66-gatekeeper-essential-operations). In CRUDE mode, send these as separate requests to the `mcp_aql_read` tool of the Dollhouse server: `get_active_elements`; optionally `get_permission_authority` and `get_effective_cli_policies`, which take no parameters; then `deactivate_element` for the element that supplies the allowlist, or for the ensemble that owns it. Name the element by its exact name and its singular type, such as `persona` or `ensemble`. Instruction reads, batches and extra arguments get no exception.

In Single mode, use `mcp_aql` for the same separate requests. In either mode, an explicit endpoint deny can prevent recovery. Activation and restore check both the summary and self-deactivation before publishing the policy.

### 4. Review agents and elements

#### Elements

The upgrade leaves element definitions unchanged. Activating or restoring an element can fail if a policy would block the recovery requests described under Allowlists. For an ensemble, the check includes the members listed in its definition, even if they were skipped during activation.

#### Agents

An agent's definition can carry `tools.allowed` and `tools.denied` lists. If you used discrete mode, these lists now take effect when the agent runs. The server turns them into restrictions on the agent's later calls. Users who were already on MCP-AQL see no change.

If an agent has a `gatekeeper` policy, the server uses that policy instead of any restriction built from `tools`. Adding a `gatekeeper` policy for one operation can therefore drop every restriction that `tools` gave. When you switch to a `gatekeeper` policy, carry over all the existing restrictions.

The `tools` lists recognize only the five endpoint names: `mcp_aql_create`, `mcp_aql_read`, `mcp_aql_update`, `mcp_aql_delete` and `mcp_aql_execute`. This holds in single mode too. An agent whose `tools.allowed` names only `mcp_aql` is denied all five operation classes, because `mcp_aql` is not recognized there. Replace old individual names, such as `list_elements`, with the five endpoint names, and list only the endpoints the agent needs.

| Agent `tools` setting | Effect |
|---|---|
| `allowed` is a non-empty array | Denies every endpoint it leaves out. |
| `allowed` is an empty array | Restricts nothing by itself. |
| `allowed` is missing or not an array | The agent loader drops the whole `tools` object, so neither list restricts anything. |
| `denied` names endpoints | Denies only the endpoints it names. |
| `denied` names none of the five endpoints | Restricts nothing. |
| `denied` is not an array | The loader drops it. |

Some operations are never denied by these lists. Nine belong to running an agent: `execute_agent`, `get_execution_state`, `record_execution_step`, `complete_execution`, `continue_execution`, `abort_execution`, `get_gathered_data`, `prepare_handoff` and `resume_from_handoff`. Seven are safety and permission operations: `confirm_operation`, `verify_challenge`, `release_deadlock`, `request_blocked_agent_reset`, `permission_prompt`, `approve_cli_permission` and `get_pending_cli_approvals`.

After you change the lists, run the agent and confirm that an action you meant to block is refused.

### 5. Update instructions that name removed tools

An instruction that tells the model to call a removed tool by name now points at a tool that does not exist. A direct call fails with `Unknown tool: list_elements`. See [Troubleshooting](#unknown-tool-error) for other causes. Reword the instruction to the MCP-AQL form in the table above. For example, use `{ "operation": "list_elements", "params": { "element_type": "persona" } }` on `mcp_aql_read`.

### 6. Check integration changes

Read this step if you use integrations. A provider is the external service an integration talks to. An integration spec describes a provider's API, and a generated integration skill is a skill the server builds from a spec.

#### Specs and skills

`ingest_openapi_spec` is now two operations. Use `create_integration_spec` for a new spec. Use `update_integration_spec` for an existing one, and pass the `specHash` that `list_integration_operations` returns as `expected_spec_hash`. The field is optional, but it lets the server detect a conflicting change. No single call upserts.

A spec write never regenerates a skill in the same call. Call `create_integration_skill` or `update_integration_skill` separately.

A skill update no longer creates a revision automatically when the existing skill has your edits. `update_integration_skill` refuses with `integration_skill_protected`.

#### Skill statuses

`list_integration_operations` shows a status for each generated skill. It compares the stored skill with what the server would generate today, using the skill's content and ownership. Listing only reports each skill's status. It does not regenerate or overwrite anything. An activated skill keeps supplying its stored text until you update it. A skill that was `current` before the upgrade can now show `outdated`, because the text the server generates can change without any edit by you.

| Status | What it means | What to do |
|---|---|---|
| `current` | The stored skill matches what the server would generate. | Nothing. An update returns `no-op`. |
| `outdated` | You have not edited the skill, and it differs from freshly generated output. | Call `update_integration_skill` with `provider` and `skill_name`. |
| `legacy` | The skill has no stored hash of its generated content. | Keep it. Call `create_integration_skill` with `provider` and a new `skill_name`. |
| `edited` | The skill has a stored hash, but ownership or edit checks prevent a safe automatic replacement. | Call `create_integration_skill` with `provider` and a different `skill_name`. |
| `unreadable` | Validation, loading or listing failed. | Repair the skill or collection named in the report, then regenerate. |

#### Approving integration writes

By default, an outbound POST, PUT, PATCH or DELETE sent through `integration_request` needs approval for that particular request (`DOLLHOUSE_INTEGRATION_WRITE_APPROVAL=on`). A promoted tool, which is a separately advertised shortcut for one provider operation, follows the same rule. A GET has no default write requirement.

To approve a write:

1. Send `integration_request` to `mcp_aql_execute`, or to `mcp_aql` in single mode, with the provider, method, path, and any query or body. If no approval matches, the server stops before anything is sent and returns `integration_request_approval_required`. The response includes `approvalRequest.requestId` and `approvalRequest.allowedScopes`. A policy denial looks different and cannot be approved this way.
2. Review the pending action. If you need a list, call `get_pending_cli_approvals` on `mcp_aql_read`, or on `mcp_aql` in single mode.
3. In the same session, send `approve_cli_permission` to `mcp_aql_execute` (or `mcp_aql`) with `request_id` set to the returned ID and `scope` set to `"single"`. Single use is the only scope allowed for a write. See [`approve_cli_permission`](../reference/api-reference.md#approve_cli_permission) in the API reference.
4. Retry the original call with the same arguments. The approval is used up when the retry matches it. Changed input, or a second use, needs a fresh approval.

Who approves depends on the transport. On stdio, the operator reviews a native dialog and approves it, and verifies with an authenticator if one is enrolled. Refusal, expiry or an unavailable dialog prevents approval. On other transports, the server records the approval directly, so an HTTP bridge must arrange its own human decision if you need one. `confirm_operation` cannot substitute for this approval.

Other policies can still demand approval for a GET. Turning off the default leaves those policies in place.

### 7. Check output and behavior that changed

In `search_collection_enhanced`, the page-size parameter is `pageSize`. The old `limit` was ignored, so a request that relied on it returned the default number of results.

Several denial, not-found and hint messages are reworded. Workflows should rely on structured fields such as `success`, an error `code` and status values, not on message wording. A call can also succeed at the outer level and carry an error inside its data, as a duplicate import does, so check the inner result too.

On `import_element`, `overwrite: true` skips only the first check for an existing element. The import still fails if an element with that name exists. To import a separate copy, give it a new name. See [Element already exists](../architecture/mcp-aql/DEBUGGING.md#element-already-exists) in the debugging guide.

---

## Legacy configuration tools

The legacy tools were scattered across different modules and lacked consistency:
- User identity tools (`set_user_identity`, `get_user_identity`, `clear_user_identity`)
- Display configuration tools (`configure_indicator`, `get_indicator_config`)
- Collection submission tools (`configure_collection_submission`, `get_collection_submission_config`)

They were deprecated in v1.9.x and removed in v2.0.0. Call the `dollhouse_config` operation (or `portfolio_config` for collection submission) through `mcp_aql_read` in CRUDE mode or `mcp_aql` in single mode.

The `dollhouse_config` operation supports:
- Consistent API across all configuration types
- Support for nested configuration paths (dot notation)
- Export/import capabilities for backups
- Configuration wizard for guided setup

---

## Migration examples

The examples below call the tools through the MCP client SDK. Each "New" example sends the `operation` and `params` shown. The "Old" examples show the removed tools for comparison and no longer work. In single mode, use `mcp_aql` as the tool name for every operation.

### User identity management

#### Old: `set_user_identity`
```javascript
// Removed tool
await client.callTool({
  name: "set_user_identity",
  arguments: {
    username: "octocat",
    email: "octocat@github.com"
  }
});
```

#### New: `dollhouse_config`
```javascript
await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "set",
      setting: "user.username",
      value: "octocat"
    }
  }
});

await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "set",
      setting: "user.email",
      value: "octocat@github.com"
    }
  }
});
```

---

#### Old: `get_user_identity`
```javascript
// Removed tool
const result = await client.callTool({ name: "get_user_identity", arguments: {} });
```

#### New: `dollhouse_config`
```javascript
const result = await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "get",
      setting: "user"  // Get entire user section
    }
  }
});

// Or get specific field
const username = await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "get",
      setting: "user.username"
    }
  }
});
```

---

#### Old: `clear_user_identity`
```javascript
// Removed tool
await client.callTool({ name: "clear_user_identity", arguments: {} });
```

#### New: `dollhouse_config`
```javascript
await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "reset",
      section: "user"  // Clears entire user section
    }
  }
});
```

---

### Display indicator configuration

#### Old: `configure_indicator`
```javascript
// Removed tool
await client.callTool({
  name: "configure_indicator",
  arguments: {
    enabled: true,
    style: "compact",
    includeEmoji: true,
    includeVersion: false
  }
});
```

#### New: `dollhouse_config`
```javascript
await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "set",
      setting: "display.indicator.enabled",
      value: "true"
    }
  }
});

await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "set",
      setting: "display.indicator.style",
      value: "compact"
    }
  }
});

await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "set",
      setting: "display.indicator.showEmoji",
      value: "true"
    }
  }
});

await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "set",
      setting: "display.indicator.showVersion",
      value: "false"
    }
  }
});
```

---

#### Old: `get_indicator_config`
```javascript
// Removed tool
const config = await client.callTool({ name: "get_indicator_config", arguments: {} });
```

#### New: `dollhouse_config`
```javascript
const config = await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "get",
      setting: "display.indicator"
    }
  }
});
```

---

### Collection submission configuration

#### Old: `configure_collection_submission`
```javascript
// Removed tool
await client.callTool({
  name: "configure_collection_submission",
  arguments: {
    autoSubmit: true
  }
});
```

#### New: `portfolio_config`
```javascript
await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "portfolio_config",
    params: {
      auto_submit: true
    }
  }
});
```

---

#### Old: `get_collection_submission_config`
```javascript
// Removed tool
const config = await client.callTool({ name: "get_collection_submission_config", arguments: {} });
```

#### New: `portfolio_config`
```javascript
const config = await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "portfolio_config",
    params: {}
  }
});
```

---

## Advanced `dollhouse_config` features

The `dollhouse_config` operation also supports the following actions.

### Export configuration
```javascript
// Export entire configuration as YAML
const backup = await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "export",
      format: "yaml"  // or "json"
    }
  }
});
```

### Import configuration
```javascript
// Use the path to a saved YAML backup on the server.
await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "import",
      data: "backup.yaml"
    }
  }
});
```

### Reset specific sections
```javascript
// Reset just the sync configuration to defaults
await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "reset",
      section: "sync"
    }
  }
});
```

### Configuration wizard
```javascript
// Run interactive configuration wizard (when available)
await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "wizard"
    }
  }
});
```

### View all configuration
```javascript
// Get complete configuration
const allConfig = await client.callTool({
  name: "mcp_aql_read",
  arguments: {
    operation: "dollhouse_config",
    params: {
      action: "get"
      // No 'setting' parameter = get everything
    }
  }
});
```

---

## Configuration schema reference

The `dollhouse_config` operation supports these configuration sections:

### User configuration
- `user.username` - Your username for attribution
- `user.email` - Your email address
- `user.display_name` - Display name (optional)

### GitHub authentication
- `github.auth.client_id` - OAuth app client ID
- `github.auth.token` - Access token (managed automatically)

### Display settings
- `display.indicator.enabled` - Show persona indicator
- `display.indicator.style` - Display style (full, minimal, compact, custom)
- `display.indicator.showEmoji` - Include emoji
- `display.indicator.showVersion` - Include version
- `display.indicator.showAuthor` - Include author
- `display.indicator.customFormat` - Custom format string

### Sync settings
- `sync.auto_sync` - Auto-sync on changes
- `sync.default_mode` - Default sync mode (additive, mirror, backup)
- `sync.default_direction` - Default direction (push, pull, both)

### Collection settings
- `portfolio_config` parameter `auto_submit` - Auto-submit to collection after upload
- `collection.cache_ttl` - Cache time-to-live
- `collection.default_visibility` - Default visibility for submissions

### Portfolio settings
- `portfolio.repository_name` - GitHub repository name
- `portfolio.default_visibility` - Default repository visibility (public, private)

---

## Migration checklist

Use this checklist to ensure complete migration:

- [ ] Delete `MCP_INTERFACE_MODE=discrete` from your client configuration
- [ ] Update requests that use removed tool names, using the table in step 2
- [ ] Review client rules, hook rules and element patterns that name individual tools
- [ ] Review agent `tools` lists and `gatekeeper` policies
- [ ] Update instructions that name removed tools
- [ ] If you use integrations, review the integration changes in step 6
- [ ] Replace all `set_user_identity` calls with `dollhouse_config` and `action: "set"`
- [ ] Replace all `get_user_identity` calls with `dollhouse_config` and `action: "get"`
- [ ] Replace all `clear_user_identity` calls with `dollhouse_config` and `action: "reset"`
- [ ] Replace all `configure_indicator` calls with `dollhouse_config` and `action: "set"`
- [ ] Replace all `get_indicator_config` calls with `dollhouse_config` and `action: "get"`
- [ ] Replace all `configure_collection_submission` calls with `portfolio_config` and a boolean `auto_submit`
- [ ] Replace all `get_collection_submission_config` calls with `portfolio_config` and `params: {}`
- [ ] Route configuration calls through the MCP-AQL endpoint for your mode
- [ ] Update any automation scripts or workflows
- [ ] Update documentation/comments referencing old tools

---

## Troubleshooting

### "Unknown tool" error

`Unknown tool: <name>` means the server has no tool with that name. Often the tool belonged to discrete mode or was one of the legacy configuration tools. Find the name in the [replacement table](#2-update-requests-that-use-removed-tool-names) and send that operation through the listed endpoint. For the legacy configuration tools, call the `dollhouse_config` operation (or `portfolio_config` for collection submission) through your MCP-AQL endpoint.

The name may also be misspelled, or it may be an endpoint name that your endpoint mode does not offer, such as `mcp_aql_read` in single mode or `mcp_aql` in CRUDE mode. Check the name against the tools your client lists.

### Configuration not persisting

The `dollhouse_config` operation uses the same configuration backend as the legacy tools. If settings aren't persisting:

1. Check file permissions on `~/.dollhouse/config.yaml`
2. Ensure the directory exists and is writable
3. Check logs for configuration write errors

### Migration of existing configuration

Existing configuration set via legacy tools is automatically available via `dollhouse_config`. No manual migration needed - just change your tool calls.

---

## Getting help

If you encounter issues during migration:

1. Check the [Configuration Schema Reference](../reference/config-schema.md) for valid settings
2. Review [API Reference](../reference/api-reference.md) for `dollhouse_config` examples
3. Send `dollhouse_config` with `action: "get"` to see the current configuration state
4. Check the [Troubleshooting Guide](./troubleshooting.md) for common issues
5. Open an issue on GitHub with configuration export output

---

## Summary

| Legacy Tool | New Approach | Action |
|-------------|--------------|--------|
| `set_user_identity` | `dollhouse_config` | `action: "set"` with `setting: "user.username"` |
| `get_user_identity` | `dollhouse_config` | `action: "get"` with `setting: "user"` |
| `clear_user_identity` | `dollhouse_config` | `action: "reset"` with `section: "user"` |
| `configure_indicator` | `dollhouse_config` | `action: "set"` with `setting: "display.indicator.*"` |
| `get_indicator_config` | `dollhouse_config` | `action: "get"` with `setting: "display.indicator"` |
| `configure_collection_submission` | `portfolio_config` | `params: { auto_submit: true }` |
| `get_collection_submission_config` | `portfolio_config` | `params: {}` |

For configuration settings, set `arguments.operation` to `"dollhouse_config"` and put the action and settings in `arguments.params`. Use dot notation for nested settings. For collection submission, use `portfolio_config` as shown above.
