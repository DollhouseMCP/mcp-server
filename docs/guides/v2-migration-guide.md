# Migrating to DollhouseMCP v2.0

When creating or editing a memory, set `metadata.retentionDays` to whole days (1–999999), or set `metadata.retention_policy.default` to `"30 days"` or `"permanent"`. A change affects new entries only. Automatic cleanup is configured separately.

## TL;DR — What You Need to Know

**If you used discrete mode, check your permission rules.** Discrete mode, which exposed one tool per operation, has been removed from the server. That change is separate from the v2.0 changes described below. Rules written for discrete mode tool names no longer protect the same actions. By default, the server confirms create, update, delete and execute calls itself and does not wait for a person. The [upgrade guide](migration-from-legacy-tools.md#upgrading-from-discrete-mode) explains what to review.

For v2.0 itself, install it, restart your client, and expect the following.

1. **Your agents auto-upgrade.** The first time you run a v1.x agent, the server converts it to the v2.0 format automatically. When backups are enabled, the server tries to back up your original V1 agent (at `~/.dollhouse/portfolio/.backups/agents/`). The file is then updated in place with the V2 format. It still does the same thing — the new format just has more capabilities available.

2. **Your memories stick around.** Retention enforcement is opt-in and disabled by default in both v1.x and v2.0 — memories are permanent unless you explicitly configure a retention policy. No action needed.

3. **Backups are made before changes.** When backups are enabled, the server makes a backup at `~/.dollhouse/portfolio/.backups/` before it saves over or deletes an element. A backup can be turned off, or can fail without stopping the operation, and a new element has no earlier version to back up. Check that a backup exists before you rely on it.

If you use elements that restrict what an assistant may do, such as allowlists or ensembles, read the [recovery notes](../security/architecture.md#66-gatekeeper-essential-operations). The server can refuse to activate or restore an element when its policy would block the requests needed to recover.

That's it for most users. The detailed technical changes are below if you need them.

---

## Quick Migration Checklist

For users who want to be thorough:

- [ ] Install v2.0 and restart your MCP client
- [ ] If you used discrete mode, review permission rules that match individual tool names
- [ ] If you have agents, run one to trigger auto-upgrade to V2 schema
- [ ] If you want time-limited memories, enable retention policy and add explicit `retentionDays` values
- [ ] Explore new features: ensembles, introspection, community collection

---

## 1. Tool Interface: Discrete Tools → MCP-AQL

The biggest change in v2.0 is how you interact with the server.

### Before (v1.x): Many Discrete Tools

v1.x exposed ~40 individual tools, each with its own name and parameters:

```
create_persona({ name: "my-persona", instructions: "..." })
list_personas()
activate_persona({ name: "my-persona" })
create_skill({ name: "my-skill", content: "..." })
```

### After (v2.0): 5 CRUDE Endpoints

v2.0 routes all operations through 5 semantic endpoints:

```
mcp_aql_create({ operation: "create_element", params: { element_name: "my-persona", element_type: "persona", description: "Writing assistant", instructions: "Help revise drafts." }})
mcp_aql_read({ operation: "list_elements", element_type: "personas" })
mcp_aql_read({ operation: "activate_element", params: { element_name: "my-persona", element_type: "persona" }})
mcp_aql_create({ operation: "create_element", params: { element_name: "my-skill", element_type: "skill", description: "Review drafts", content: "Check spelling and grammar." }})
```

The 5 endpoints are:

| Endpoint | What It Does | Default behavior |
|----------|-------------|-------------------|
| `mcp_aql_create` | Add new things | Confirmed by the server, no prompt to you |
| `mcp_aql_read` | Read elements, activate and deactivate them, and manage configuration | No confirmation needed |
| `mcp_aql_update` | Modify existing things | Confirmed by the server, no prompt to you |
| `mcp_aql_delete` | Remove things | Confirmed by the server, no prompt to you |
| `mcp_aql_execute` | Run agents and workflows | Confirmed by the server, no prompt to you |

[Section 4](#4-the-gatekeeper-new-in-v20) explains what this means.

### Configuration Options

The tool interface is configurable via environment variable:

| Mode | Env Var | Tools Exposed |
|------|---------|--------------|
| **CRUDE (default)** | `MCP_AQL_ENDPOINT_MODE=crude` | 5 CRUDE endpoints |
| Single | `MCP_AQL_ENDPOINT_MODE=single` | 1 unified `mcp_aql` endpoint |

Separately from v2.0, discrete mode has been removed. The server refuses to start with `MCP_INTERFACE_MODE=discrete`. [Review permission rules](migration-from-legacy-tools.md#3-review-permission-rules-and-allowlists) before removing the setting.

### Upgrading from discrete mode

The [upgrade guide](migration-from-legacy-tools.md#upgrading-from-discrete-mode) lists the operation that replaces each removed tool (`reload_elements` has no replacement), shows how to pass parameters, and explains how to update permission rules that match tool names.

---

## 2. Parameter Naming: camelCase → snake_case

All parameter names are now snake_case:

| v1.x | v2.0 |
|------|------|
| `elementName` | `element_name` |
| `elementType` | `element_type` |

Both forms are accepted during the transition period — the server normalizes internally. But snake_case is the canonical form and should be used in new code.

---

## 3. Operation Name Changes

Several operations were renamed for clarity:

| v1.x Operation | v2.0 Operation | Endpoint |
|---------------|---------------|----------|
| `record_agent_step` | `record_execution_step` | CREATE |
| `complete_agent_goal` | `complete_execution` | EXECUTE |
| `get_agent_state` | `get_execution_state` | READ |
| `continue_agent_execution` | `continue_execution` | EXECUTE |

New operations added in v2.0 (no v1.x equivalent):

| Operation | Endpoint | Purpose |
|-----------|----------|---------|
| `abort_execution` | EXECUTE | Stop a running agent |
| `get_gathered_data` | READ | Get aggregated execution data |
| `prepare_handoff` | EXECUTE | Serialize agent state for session transfer |
| `resume_from_handoff` | EXECUTE | Resume from a handoff block |
| `confirm_operation` | EXECUTE | Record a confirmation for an operation. The record does not show that a person agreed |
| `introspect` | READ | Discover available operations at runtime |
| `query_elements` | READ | Structured filtering with tags, category, author |
| `upgrade_element` | UPDATE | Convert v1 elements to v2 format |
| `validate_element` | READ | Validate an element by name |

### Activation Routing Change

`activate_element` and `deactivate_element` moved from CREATE to **READ** in v2.0. Both change session state. The read endpoint also carries `dollhouse_config`, which can change configuration. Send these operations to `mcp_aql_read` in CRUDE mode or to `mcp_aql` in single mode.

---

## 4. The Gatekeeper (New in v2.0)

v2.0 introduces the **Gatekeeper**, a permission system that checks each operation on the server before it runs. This is the most significant behavioral change from v1.x.

### What It Does

For each operation, the Gatekeeper makes four checks in order:

1. It checks that the operation was sent to the endpoint that carries it.
2. It resolves the policies of any active elements. An element policy can allow, confirm or deny operations.
3. It looks for a saved confirmation that already covers the call.
4. It applies the permission level that results.

A denial at any point stops the request. Integration writes follow a separate approval path.

Reads, including activation and deactivation, need no confirmation. By default the server does not ask anyone to approve a create, update, delete or execute call. It supplies the confirmation itself, lets the call through, and saves nothing for later calls. A few operations have their own setting.

### What This Means for You

If you want a person to approve a delete, set that up in your client. A confirmation recorded through `confirm_operation` does not show that a person agreed.

Use `gatekeeper.deny` to block an operation by name. A `confirm` entry in an element policy is not a veto. The [upgrade guide](migration-from-legacy-tools.md#what-the-server-does-by-default) explains how `confirm` and `allow` entries behave. Other checks still apply, including separate integration approvals and client prompts.

### Configuration

```bash
# Skip the operation-level policy and confirmation (not recommended)
DOLLHOUSE_GATEKEEPER_ENABLED=false

# Skip the policies of active elements, including their denies
DOLLHOUSE_GATEKEEPER_ELEMENT_POLICY_OVERRIDES=false
```

Neither setting turns off every check. Checks that run independently of the Gatekeeper, such as verification challenges and integration approvals, still apply.

---

## 5. Agent Schema: V1 → V2

Agent metadata has been significantly restructured. V1 agents still load and execute — the server auto-converts them on first execution.

### Key Differences

| Aspect | v1.x | v2.0 |
|--------|------|------|
| Goals | Freeform string | Parameterized template with `parameters` and `successCriteria` |
| Decision-making | Server-side rules | LLM-driven with advisory signals |
| Element activation | Type-specific | Element-agnostic `activates` object |
| System prompt | Implicit (in body) | Explicit `systemPrompt` field |
| Access control | None | `gatekeeper` policy on the agent |
| Failure recovery | Manual | `resilience` policy (retry, continue, abort) |

### V2 Agent Example

```yaml
---
name: code-reviewer
type: agent
description: Reviews code for quality and security
goal:
  template: "Review {files} for {review_type} issues"
  parameters:
    - name: files
      type: string
      required: true
    - name: review_type
      type: string
      required: true
  success_criteria:
    - "All issues documented"
    - "Recommendations provided"
activates:
  personas: ["security-analyst"]
  skills: ["code-review", "threat-modeling"]
tools:
  allowed: ["mcp_aql_read"]
system_prompt: "You are a thorough code reviewer..."
resilience:
  max_retries: 3
  on_step_limit_reached: continue
---
# Code Reviewer

Detailed methodology and reference material...
```

In this example, `tools.allowed` lists `mcp_aql_read`. A non-empty `allowed` list denies every endpoint it leaves out, with exceptions for agent lifecycle and safety operations such as `execute_agent` and `verify_challenge`. See the [upgrade guide](migration-from-legacy-tools.md#4-review-agents-and-elements) for the rules.

### Auto-Conversion

V1 agents are automatically converted to V2 on first execution via `execute_agent`. When backups are enabled, the server tries to back up the original V1 file before saving the conversion (via the universal backup system at `~/.dollhouse/portfolio/.backups/agents/`). The file is then updated in place with the V2 format. You can also explicitly convert with:

```
mcp_aql_update({ operation: "upgrade_element", params: { element_name: "my-agent", element_type: "agent" } })
```

---

## 6. Ensembles (New Element Type)

v2.0 adds a 6th element type: **ensembles**. These bundle multiple elements into coordinated configurations with activation strategies and conflict resolution.

```yaml
---
name: development-team
type: ensemble
description: Coordinated development workflow
activation_strategy: all
elements:
  - element_name: technical-analyst
    element_type: persona
    role: primary
    priority: 80
  - element_name: code-review
    element_type: skill
    role: support
    priority: 60
---
```

Activating an ensemble activates its members according to the ensemble's settings, so some members may not be activated. An active ensemble can still apply policy from its definition, even if a member was skipped or deactivated separately. If a member's restriction stays in effect through its ensemble, an authorized user can deactivate the owning ensemble.

No migration needed — v1.x simply doesn't have ensembles. They're additive.

---

## 7. Memory Retention & Backups

| | v1.x | v2.0 |
|--|------|------|
| **Retention enforcement** | Opt-in (disabled by default) | Opt-in (disabled by default) |
| **Default per-memory retention** | Permanent | Permanent |
| **Backup system** | None | Pre-save and pre-delete backups, when enabled |

Retention enforcement is **disabled by default** in both versions (`retentionPolicy.enabled: false` in ConfigManager). Memories are permanent unless you explicitly enable retention and set a retention period:

```yaml
---
name: my-session-notes
type: memory
retentionDays: 30  # days — only enforced when retention policy is enabled
---
```

To enable automatic retention enforcement, set `retentionPolicy.enabled: true` in your DollhouseMCP configuration (`~/.dollhouse/config.yaml`).

Backups are stored at `~/.dollhouse/portfolio/.backups/{type}/YYYY-MM-DD/` with a default maximum of 3 per element per day (configurable via `DOLLHOUSE_MAX_BACKUPS_PER_ELEMENT`).

---

## 8. Introspection (New in v2.0)

v2.0 introduces a self-describing API. Instead of hard-coding operation knowledge, the AI can discover capabilities at runtime:

```
mcp_aql_read({ operation: "introspect", params: { query: "operations" } })
mcp_aql_read({ operation: "introspect", params: { query: "format", name: "agent" } })
mcp_aql_read({ operation: "introspect", params: { query: "categories" } })
```

This eliminates the need to maintain static tool documentation — the server is the source of truth.

---

## 9. Element Dual-Field System

v2.0 introduces separate `instructions` and `content` fields for elements:

- **`instructions`**: Behavioral directives in command voice ("You ARE...", "ALWAYS...")
- **`content`**: The markdown body — reference material, methodology, examples

In v1.x, everything lived in the markdown body. In v2.0, the body becomes `content` and behavioral instructions can be specified separately in YAML front matter.

Both approaches work — the server handles the mapping. But the dual-field system is recommended for new elements because it separates "how to behave" from "what to reference."

---

## Environment Variables Reference

New configuration options in v2.0:

| Variable | Default | Purpose |
|----------|---------|---------|
| `MCP_AQL_ENDPOINT_MODE` | `crude` | MCP-AQL mode (`crude` or `single`) |
| `DOLLHOUSE_GATEKEEPER_ENABLED` | `true` | Enable/disable gatekeeper |
| `DOLLHOUSE_GATEKEEPER_ELEMENT_POLICY_OVERRIDES` | `true` | Enable/disable the rules of active elements |
| `DOLLHOUSE_GITHUB_OWNERSHIP_POLICY` | `confirm` | Authorship-aware GitHub ownership policy for CLI permission hooks (#3153): agents may comment on or review any PR/issue, but merging, editing, closing, marking ready, updating the branch, pushing to a PR head branch or editing/closing an issue is gated on who authored it. `off` disables, `confirm` asks the human, `deny` blocks. Fails closed (asks) when the lookup fails. |
| `DOLLHOUSE_GITHUB_OWNER_LOGIN` | *(unset)* | GitHub login of the human who owns this session. When unset, resolved from the authenticated `gh` user. |
| `DOLLHOUSE_GITHUB_TEAMMATES` | *(unset)* | Comma-separated GitHub logins whose PRs and issues the agent may also modify. |
| `DOLLHOUSE_MAX_BACKUPS_PER_ELEMENT` | `3` | Max backups per element per day (1-50) |
| `DOLLHOUSE_SESSION_ID` | auto | Session identifier for activation persistence |
| `DOLLHOUSE_USER` | OS username | Author attribution for created elements |
| `DOLLHOUSE_WEB_AUTH_ENABLED` | `false` | Enforce Bearer token auth on the management console (port 41715), when running. In HTTP mode it requires `DOLLHOUSE_HTTP_WEB_CONSOLE=true` and disabled or single-user sign-in; see [management console availability](./deployment-configuration.md#web-console). Phase 1 default-off — will flip to `true` in a follow-up release. |
| `DOLLHOUSE_CONSOLE_TOKEN_FILE` | `~/.dollhouse/run/console-token.auth.json` | Optional override for the console token file path. |
| `DOLLHOUSE_CONSOLE_ROTATION_REQUIRE_CONFIRMATION` | `true` | Require out-of-band confirmation (Phase 2: OS dialog or TOTP) for token rotation. Set `false` for headless CI. |
| `DOLLHOUSE_INTEGRATION_DESCRIPTOR_SEED_DIR` | *(unset)* | Directory of curated integration descriptor seed files (data, not code) loaded into the descriptor store at web-console bootstrap. Per-provider deployment OAuth credentials are read separately from `DOLLHOUSE_INTEGRATION_<ID>_CLIENT_ID` / `_CLIENT_SECRET`. |
| `DOLLHOUSE_INTEGRATION_WRITE_APPROVAL` | `on` | Require a single-use approval for outbound integration writes (POST, PUT, PATCH, DELETE). Set `off` to disable. |
| `DOLLHOUSE_MCP_SERVER_NAME` | *(unset)* | Your client's server key, if it isn't `dollhousemcp` or `DollhouseMCP`. Used for integration classification and managed permission rules. |
| `DOLLHOUSE_WEB_CONSOLE_COLLECTION_ENABLED` | `false` | Enable collection catalog browse routes (`/api/v1/collection/*`) and the Portfolio tab's Collection source. Drives server-funded outbound GitHub traffic under a shared rate budget — opt in deliberately, and set a zero-scope `GITHUB_TOKEN` to raise the budget from 60 to 5,000 req/hr. Install into the portfolio additionally requires `DOLLHOUSE_WEB_CONSOLE_PORTFOLIO_WRITE_ROUTES_ENABLED`. |

---

## Getting Help

- **Onboarding guide**: [Getting Started](public-beta-onboarding.md)
- **LLM reference**: [LLM Quick Reference](llm-quick-reference.md)
- **Understanding permissions**: [Why DollhouseMCP](why-dollhousemcp.md)
- **Troubleshooting**: [Troubleshooting Guide](troubleshooting.md)
- **Issues**: [github.com/DollhouseMCP/mcp-server/issues](https://github.com/DollhouseMCP/mcp-server/issues)
