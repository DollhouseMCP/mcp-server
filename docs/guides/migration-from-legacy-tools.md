# Upgrading from Discrete Mode and the Legacy Configuration Tools

**Last Updated:** December 19, 2026
**Legacy configuration tools:** deprecated in v1.9.x, removed in v2.0.0

This page covers two removals.

Discrete mode, which exposed one tool per operation, has been removed. You selected it with `MCP_INTERFACE_MODE=discrete`. The MCP tool server refuses to start over stdio or HTTP with that setting. Standalone `--web` logs a warning and continues without starting the MCP tool server. Review your permission rules before removing it. Other values produce a warning. In MCP-AQL you send `{ operation, params }` to an endpoint tool. In CRUDE mode, the default, there are five endpoint tools named for create, read, update, delete and execute. In single mode there is one tool, `mcp_aql`. You choose between the two with `MCP_AQL_ENDPOINT_MODE`.

The legacy configuration tools, such as `set_user_identity` and `configure_indicator`, were replaced by the `dollhouse_config` operation (or `portfolio_config` for collection submission). They are covered in [Legacy configuration tools](#legacy-configuration-tools).

> **Check your permission rules before you restart your client.** Your client’s own rules for individual tools such as `delete_element` no longer match the new endpoint names. The Dollhouse permission hook still applies matching external deny and confirm patterns. Exact operation rules still apply on the server. [Step 3](#3-review-permission-rules-and-allowlists) shows what to check.

You need to act on the first removal if any of these is true:

- Your client configuration contains `MCP_INTERFACE_MODE=discrete`.
- Your client has permission rules that name individual Dollhouse tools.
- Your agents or elements restrict tools.
- Your scripts or prompts call Dollhouse tools by name.

The steps below cover each case. Step 3 is the one that can leave you less protected, so do it before you restart.

---

## Upgrading from discrete mode

Before upgrading, save secure copies of your server and client configuration, host permissions, hook rules and element policy files.

### 1. Remove the discrete mode setting

Delete `MCP_INTERFACE_MODE=discrete` from your client configuration.

To choose between five endpoint tools and one, set `MCP_AQL_ENDPOINT_MODE` to `crude` (the default) or `single`. If you set `MCP_AQL_MODE`, replace it with `MCP_AQL_ENDPOINT_MODE`. The server ignores `MCP_AQL_MODE` and warns at startup.

### 2. Update requests that use removed tool names

In CRUDE mode, send each request to the endpoint tool listed in the table below. In single mode, send every request to `mcp_aql` with the same `operation` and `params`. For example, this request goes to `mcp_aql_read`:

```json
{ "operation": "list_elements", "params": { "element_type": "persona" } }
```

For example, to activate an installed skill named `code-reviewer`, change the call as follows.

- Before, call `activate_element` with `{"type":"skill","name":"code-reviewer"}`.
- After, call `mcp_aql_read` (or `mcp_aql` in single mode) with `{"operation":"activate_element","params":{"element_type":"skill","element_name":"code-reviewer"}}`.

The reply’s text block contains the serialized result and may include context or policy text after it while an element is active, so do not assume the whole block parses as JSON.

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

**If two elements block each other.** If you activate two or more elements separately and each denies the old `deactivate_element` tool, the hook refuses ordinary requests to deactivate any of them in either mode. One such element alone can still be deactivated. Before or after upgrading, update or remove the old rules in `denyPatterns`. For human approval, use a client or hook rule on the current endpoint. Putting `deactivate_element` in `gatekeeper.deny` can prevent activation.

1. If you’re already blocked, correct the stored rules and retry after the policies refresh. If the web console shows your session and lets you deactivate elements, try removing one there.
2. If you can reset the whole session’s activations, send `{"operation":"release_deadlock"}` to `mcp_aql_create` (or `mcp_aql` in single mode) and follow the approval prompt. On success, this deactivates **all active elements in the session** and clears its saved activations.

The sections below explain why.

#### What stops matching

Element policies use exact operation names in `allow`, `confirm` and `deny`. For example, use `deny: [delete_element]`. Aliases and their canonical operation share one policy. Wildcards in these lists have no effect. External tool patterns still support wildcards.

Host rules still match the tool name your client sends. A rule for `mcp__<server>__delete_element` cannot block `mcp__<server>__mcp_aql_delete`. Review the Claude Code permission authority report and the warnings returned at sync. Check other clients directly.

In authoritative mode Claude Code asks for approval on every single-endpoint call.

Stored deny and confirm rules naming removed tools now apply to the matching operations in **every installation**, even if you never used discrete mode. If a call is newly refused or asks for approval, check the active element's `gatekeeper.externalRestrictions` and edit its `denyPatterns` or `confirmPatterns`. The activation response identifies affected elements. For a restored session, check the server log or the active policy report.

For a stored deny or confirmation, the hook checks the old tool name for the requested operation. It uses exactly the prefix your client sent, including the server name and separators. A bare name matches a bare call. Wildcards still work. A rule for `delete_element` can restrict deletion without blocking an unrelated operation on the same endpoint. If any operation in a batch matches, the rule applies to the batch. If the hook cannot determine the operation, it checks all old names with a successor on that endpoint.

For warnings, a literal prefix such as `mcp__team__` identifies the server as `team`. You get a warning only if the tool pattern after that prefix can match an old tool name. Check every rule yourself if your server name contains `__` followed by more text, or if your host uses single underscores and your server name starts with `_`. Any rule under such a prefix can match an old tool name without a warning, even if it spells out the exact name.

The hook never transfers an allow or uses a carried confirmation to fill a missing allow. Rules that match the endpoint itself still apply. Replace retired names before writing new rules.

A stored rule for `deactivate_element` still applies when removing another element. It cannot prevent a standalone request to deactivate the element that supplied the rule or the ensemble that activated it. Essential operations and active summaries stay available. A rule for `get_agent_state` cannot protect `get_execution_state`. A rule for `get_active_elements` cannot protect the summary, but can restrict reading instructions. `reload_elements` has no successor.

#### Worked example with a narrow allowlist

Suppose a maintenance skill needs to list skills and submit edits, but must never delete an element. Replace the old per-tool allowlist with the two required hook endpoints. Keep Gatekeeper and element policy overrides enabled. Use the exact server name your client sends. For a server named `dollhousemcp`, put this in the skill's front matter.

```yaml
gatekeeper:
  externalRestrictions:
    description: Maintenance access
    allowPatterns:
      - mcp__dollhousemcp__mcp_aql_read
      - mcp__dollhousemcp__mcp_aql_update
  deny: [delete_element, activate_element, dollhouse_config]
  confirm: [edit_element]
```

Allowing the read endpoint also admits `activate_element` and configuration writes via `dollhouse_config` at the hook. The explicit operation denies above block those calls at dispatch. Review the other operations on both endpoints before granting access. In single mode replace both entries with just `mcp__dollhousemcp__mcp_aql`. That admits **`delete_element`** and all other operations at the hook. Keep the dispatch denies and review every remaining operation, or stay in five-endpoint mode.

With the skill active in a disposable portfolio, send `{"operation":"list_elements","params":{"element_type":"skill"}}` to the read endpoint. Expect a list. Send `{"operation":"delete_element","params":{"element_name":"sample","element_type":"skill"}}` to the delete endpoint. Expect refusal. Use the single endpoint for both in single mode. Gatekeeper checks operation lists on the server even when the hook allows the endpoint. For ordinary edits the server can supply confirmation itself. Require a host prompt if a person must review edits.

Gatekeeper rules that name an operation are different. A rule such as `gatekeeper.deny: ['delete_element']` matches the operation inside the request, so it still works through either endpoint mode. A client rule on a tool name sees only the tool, so it covers the whole endpoint. A permission hook can also look at the input.

#### What the server does by default

A matching `gatekeeper.deny` blocks the operation. A few infrastructure operations, such as verification and recovery, skip ordinary element rules.

By default the server does not ask anyone to approve a create, update, delete or execute call. It supplies the confirmation itself, lets the call through, and saves nothing for later calls. A few operations have their own setting. Operations that an element lists in `gatekeeper.confirm` behave the same way, so for an ordinary call a `confirm` entry and an `allow` entry look alike to the caller. Only the server's logs show the difference. Integration requests are the exception: a `confirm` rule on an integration request requires approval of that exact request.

Read operations, including `activate_element` and `deactivate_element`, need no confirmation.

The server's other checks and your client's own prompts still apply, such as a blocked agent, a required verification and the separate approval for integration writes. Because `confirm_operation` is approved automatically, a recorded confirmation does not show that a person agreed.

Two settings change this behavior, and neither turns off every check. `DOLLHOUSE_GATEKEEPER_ENABLED=false` keeps the check that each request goes to the right endpoint and skips the rest of the Gatekeeper's operation checks. `DOLLHOUSE_GATEKEEPER_ELEMENT_POLICY_OVERRIDES=false` skips the policies of active elements, including their denies and scope restrictions. It keeps the operation defaults and any saved confirmations. With either setting, the server's other safeguards still run, including the separate integration approvals.

#### Tool names your client shows

**Client prompts may change.** All five endpoint tools and the single tool now advertise that they can change or overwrite data. Hosts that grouped read-only tools may prompt even for a list request. The READ tool also handles activation and configuration writes. On CREATE, a `sync_portfolio` mirror pull can delete local elements. Both `import_persona` with `overwrite: true` and a `portfolio_element_manager` download with `options.force: true` can replace local elements. `import_element` rejects duplicate names even with overwrite enabled. Routing and server checks are independent of these hints.

In operation introspection, `destructive: true` means “not known to be read-only.” A read such as `get_capabilities` or `get_permission_authority` can have this flag. Check the operation and its arguments to understand its effects.

In CRUDE mode, your client shows five tools, for example `mcp__<server>__mcp_aql_read`. In single mode it shows one tool, `mcp__<server>__mcp_aql`, which carries every operation. A pattern written as `mcp_aql_*` does not match the single tool.

Pre-approving a tool in your client covers every operation that tool routes. Even `mcp_aql_read` carries operations that change session or configuration state: `activate_element`, `deactivate_element`, and `dollhouse_config` with `set`, `delete`, `reset` or `import`. The other four endpoints and `mcp_aql` carry operations that create, edit, delete and execute. Do not replace one old read-only rule with a rule that covers a whole endpoint, such as `mcp_aql_*`, or the single tool `mcp_aql`. Before you pre-approve an endpoint, review every operation it carries. Set DollhouseMCP's own Gatekeeper policies separately.

#### Allowlists

An active element can supply `externalRestrictions.allowPatterns`. If any allowlist is active and no pattern matches the tool name, the permission hook refuses the call, unless an earlier rule or an exemption decides it first. Patterns from all active elements are combined. An allowlist that names only removed tools, with no other matching pattern, therefore refuses calls to the new tool names.

Keep the allowlist and add only the tool names you need: the specific endpoint names in CRUDE mode, or `mcp__<server>__mcp_aql` in single mode, which admits every operation. A match passes only the allowlist check. Every other check still applies. Afterward, test one call you intend to allow and one you intend to refuse.

If the allowlist leaves out the endpoint, you can still recover in two separate requests. Use `mcp_aql_read` in CRUDE mode or `mcp_aql` in single mode.

1. Send `get_active_elements` without parameters to see the active names and types.
2. Send `deactivate_element` with the exact name and singular type of the element that supplies the allowlist, or its immediate owning ensemble if that ensemble appears in the active policy. Explicit endpoint denies and scope restrictions can still block deactivation.

Instruction reads, batches and extra arguments get no exception. Only the READ endpoint in CRUDE mode also exempts `get_permission_authority` and `get_effective_cli_policies` without parameters. In single mode those two calls need the endpoint to pass the allowlist check.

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

#### Review old integration rules

- **Operation lists.** A prefixed tool name such as `mcp__dollhousemcp__integration_request` had no effect here. In `gatekeeper.deny` or `gatekeeper.confirm`, use the exact name `integration_request` only if the rule should cover every integration request.
- **External patterns.** The hook still checks old deny and confirm patterns for this server, as explained in [What stops matching](#what-stops-matching) in step 3. Review which calls an allowlist admits before changing an allow. Moving the last external allow into an operation list removes that allowlist.
- **Scoped rules.** Review the bare request target in `externalRestrictions`, for example `integration_request:write`. Dropping the scope would include reads too.
- **Wildcards and other servers.** Check which tools and configured server names a wildcard matches. Leave rules for another server with that server.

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

### 8. Reconnect and check the tools

Restart the server and reconnect your client so it requests `tools/list` again. Check for `mcp_aql_create`, `mcp_aql_read`, `mcp_aql_update`, `mcp_aql_delete` and `mcp_aql_execute`, or just `mcp_aql` in single mode, plus any optional tools you enable. Send `{"operation":"list_elements","params":{"element_type":"skill"}}` to `mcp_aql_read` or the single endpoint. Check that the reply lists your skills or reports an empty list.

### To roll back

Reinstall your previous 2.x release, restore its matching configuration and policies, restart the server and reconnect the client. Changing the tool interface leaves local portfolio files unchanged. Restoring configuration does not undo edits to those files.

### For applications that import the package

| Removed API or script | Replacement |
|---|---|
| `DollhouseMCPServer.executeAgent` and `ElementCRUDHandler.executeAgent` | Call `execute_agent` on EXECUTE. |
| `ElementCRUDHandler.recordAgentStep`, `completeAgentGoal`, `getAgentState` and `continueAgentExecution` | Call `record_execution_step` on CREATE, `complete_execution` on EXECUTE, `get_execution_state` on READ and `continue_execution` on EXECUTE, respectively. |
| `IToolHandler` in `src/server/types` | Use `MCPAQLHandler` with `getMCPAQLTools` from `src/server/tools/MCPAQLTools` for MCP-AQL tool definitions. |
| Modules in `src/server/tools` named `AuthTools`, `BuildInfoTools`, `CollectionTools`, `ConfigTools`, `ConfigToolsV2`, `ElementTools`, `EnhancedIndexTools`, `PersonaTools`, `PortfolioTools` and `UserTools` | Use `getMCPAQLTools` and select operations by name. |
| `ToolRegistry` methods `registerPersonaTools`, `registerElementTools`, `registerCollectionTools`, `registerPortfolioTools`, `registerAuthTools`, `registerConfigTools`, `registerEnhancedIndexTools`, `registerBuildInfoTools` and `registerIntegrationTools` | Use `ToolRegistry.registerMCPAQLTools(handler)` for MCP-AQL. Promoted integrations and remote bridges register separately through `registerPromotedIntegrationTools` and `registerRemoteMcpBridgeTools`. |
| `tools:count` and `tools:list` | Send `{"operation":"introspect","params":{"query":"operations"}}` to READ or the single endpoint to list operations. Use `tools/list` to list and count the tools your client sees. |

If you build from source, start with a clean `dist/` directory because the build leaves earlier output for removed modules in place.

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

Use `github.portfolio.repository_name` for the repository name, `github.portfolio.auto_create` for automatic repository creation and `sync.enabled` for synchronization. See the [configuration reference](../reference/config-schema.md) for more settings.

For `sync_portfolio`, set `direction` to `push` or `pull`.

---

## Migration checklist

Use this checklist to ensure complete migration:

- [ ] Save your configuration and policies for [rollback](#to-roll-back)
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
- [ ] Reconnect your client and check the tool list (step 8)

---

## Troubleshooting

### "Unknown tool" error

`Unknown tool: <name>` means the server has no tool with that name. Often the tool belonged to discrete mode or was one of the legacy configuration tools. Find the name in the [replacement table](#2-update-requests-that-use-removed-tool-names) and send that operation through the listed endpoint. For the legacy configuration tools, call the `dollhouse_config` operation (or `portfolio_config` for collection submission) through your MCP-AQL endpoint.

The name may also be misspelled, or it may be an endpoint name that your endpoint mode does not offer, such as `mcp_aql_read` in single mode or `mcp_aql` in CRUDE mode. Check the name against the tools your client lists.

### Configuration not persisting

Host settings go to the configured operator store. Personal settings go to the user store under the current user ID. Check which user and stores the server uses, verify write access for the affected scope and check the server logs for denied or failed writes.

### Migration of existing configuration

With a filesystem user store, the server checks for `config.yml` in its configuration directory only when the user has no saved settings and the operator store is new or identifies that user as the original migration owner. This happens only outside a session or in an administrator’s stdio session. An initial import saves both scopes. A retry for the original owner restores only missing user settings. Check the result with `dollhouse_config` using `action: "get"`.

---

## Getting help

If you encounter issues during migration:

1. Check the [Configuration Schema Reference](../reference/config-schema.md) for valid settings
2. Review [API Reference](../reference/api-reference.md) for `dollhouse_config` examples
3. Send `dollhouse_config` with `action: "get"` to see the current configuration state
4. Check the [Troubleshooting Guide](./troubleshooting.md) for common issues
5. When opening a GitHub issue, include only the relevant settings. Remove tokens and personal paths. Never post a raw configuration export.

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
