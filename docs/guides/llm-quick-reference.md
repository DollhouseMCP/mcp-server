# DollhouseMCP: LLM Quick Reference

When creating or editing a memory, set `metadata.retentionDays` to whole days (1–999999), or set `metadata.retention_policy.default` to `"30 days"` or `"permanent"`. A change affects new entries only. Automatic cleanup is configured separately.

This document is written for you, the AI assistant. If you have DollhouseMCP connected as an MCP server, this is what you need to know to use it effectively.

---

## Your MCP Tools

You have access to DollhouseMCP through MCP-AQL endpoints. These are the tools registered in your MCP connection:

- `mcp_aql_create` — Create new elements, add memory entries, install from collection
- `mcp_aql_read` — List, search, get details, activate elements, introspect operations
- `mcp_aql_update` — Edit existing elements
- `mcp_aql_delete` — Delete elements, clear memory entries
- `mcp_aql_execute` — Run agents, confirm operations, manage execution lifecycle

If the server runs in single mode, you have one tool, `mcp_aql`, instead of these five. Send it the same `operation` and `params`.

Every call takes an `operation` field specifying what to do, plus `params` for operation-specific parameters.

---

## Discovering What's Available

Before doing anything else, you can discover the full operation catalog:

```json
mcp_aql_read { "operation": "introspect", "params": { "query": "operations" } }
```

To get details about a specific operation (parameters, types, examples):

```json
mcp_aql_read { "operation": "introspect", "params": { "query": "operations", "name": "create_element" } }
```

To learn the correct format for creating a specific element type:

```json
mcp_aql_read { "operation": "introspect", "params": { "query": "format", "name": "persona" } }
```

---

## Core Operations

### Listing Elements

```json
mcp_aql_read { "operation": "list_elements", "element_type": "personas" }
mcp_aql_read { "operation": "list_elements", "element_type": "skills" }
mcp_aql_read { "operation": "list_elements", "element_type": "agents" }
```

Valid element types: `personas`, `skills`, `templates`, `agents`, `memories`, `ensembles`

Supports pagination: `params: { page: 1, pageSize: 20, sortBy: "name", sortOrder: "asc" }`

### Searching

```json
mcp_aql_read { "operation": "search_elements", "params": { "query": "security" } }
```

### Getting Element Details

```json
mcp_aql_read { "operation": "get_element", "element_type": "persona", "params": { "element_name": "creative-writer" } }
```

Note: `element_type` accepts both the singular (`persona`) and plural (`personas`) forms in ordinary requests. Some filters compare the value exactly as written, such as the `elementType` option of `search_collection_enhanced`.

### Activating and Deactivating

```json
mcp_aql_read { "operation": "activate_element", "params": { "element_name": "creative-writer", "element_type": "persona" } }
mcp_aql_read { "operation": "deactivate_element", "params": { "element_name": "creative-writer", "element_type": "persona" } }
mcp_aql_read { "operation": "get_active_elements" }
```

Activation changes the user's AI behavior and may change the permission surface.

### Creating Elements

```json
mcp_aql_create {
  "operation": "create_element",
  "params": {
    "element_name": "my-persona",
    "element_type": "personas",
    "description": "A helpful assistant for project management",
    "content": "# My Persona\n\nYou are a project management specialist..."
  }
}
```

For agents, use `goal` with a template and parameters:

```json
mcp_aql_create {
  "operation": "create_element",
  "params": {
    "element_name": "my-agent",
    "element_type": "agents",
    "description": "An agent that reviews pull requests",
    "content": "# PR Review Agent\n\nReview pull requests for quality...",
    "goal": {
      "template": "Review pull request {pr_number} in {repo}",
      "parameters": [
        { "name": "pr_number", "type": "string", "required": true },
        { "name": "repo", "type": "string", "required": true }
      ]
    }
  }
}
```

Elements support both `content` (the markdown body — reference material, methodology, examples) and `instructions` (behavioral directives in command voice — "You ARE...", "ALWAYS..."). For personas, `instructions` shapes the AI's behavior. For agents, `instructions` defines the execution methodology. Use `introspect query: "format"` to see the full field spec for any element type before creating one you haven't created before.

### Editing Elements

```json
mcp_aql_update {
  "operation": "edit_element",
  "params": {
    "element_name": "my-persona",
    "element_type": "personas",
    "input": { "description": "Updated description" }
  }
}
```

The `input` object contains only the fields you want to change. Unmentioned fields are preserved.

### Deleting Elements

```json
mcp_aql_delete {
  "operation": "delete_element",
  "params": { "element_name": "my-persona", "element_type": "personas" }
}
```

The server confirms a delete itself, for that call, without waiting for a person. See [The Gatekeeper](#the-gatekeeper).

---

## The Gatekeeper

The Gatekeeper checks each operation on the server before it runs. By default:

| Endpoint | What It Does | Default behavior |
|----------|-------------|-------------------|
| `mcp_aql_create` | Add new things | Confirmed by the server, no prompt to the user |
| `mcp_aql_read` | Read elements, activate and deactivate them, and manage configuration | No confirmation needed |
| `mcp_aql_update` | Modify existing things | Confirmed by the server, no prompt to the user |
| `mcp_aql_delete` | Remove things | Confirmed by the server, no prompt to the user |
| `mcp_aql_execute` | Run agents and workflows | Confirmed by the server, no prompt to the user |

Nothing waits on the user, and nothing is saved for later calls. A few operations have their own setting. The server's other checks and the user's client prompts still apply.

A confirmation recorded through `confirm_operation` does not show that a person agreed, because the server can confirm calls without one.

### Approving integration writes

Integration writes use their own approval, and `confirm_operation` cannot replace it. A write is an `integration_request` with the method POST, PUT, PATCH or DELETE. A call to a promoted tool, which is a separately advertised shortcut for one provider operation, follows the same rule. A GET needs no approval by default.

1. Send the write. If no approval matches, nothing is sent to the provider. The response carries the error `integration_request_approval_required`, with `approvalRequest.requestId` and `approvalRequest.allowedScopes`. A policy denial looks different and cannot be approved this way.
2. Tell the user what the write will do, and wait for them to agree. If you need to see what is pending, call `get_pending_cli_approvals` on `mcp_aql_read`, or on `mcp_aql` in single mode.
3. In the same session, send the approval. Replace `cli-abc123` with the `requestId` from the response. Single use is the only scope allowed for a write.

   ```json
   mcp_aql_execute { "operation": "approve_cli_permission", "params": { "request_id": "cli-abc123", "scope": "single" } }
   ```

4. Retry the original call with the same arguments. The approval is used up by the matching call. A call with changed input needs a fresh approval.

On stdio, sending the approval opens a native dialog where the operator decides, and refusal or expiry prevents approval. On other transports, the server records the approval directly, so the user's agreement in step 2 matters. A bridge in front of the server may add its own review.

### If an allowlist blocks Dollhouse calls

If an active element’s allowlist blocks the Dollhouse read tool, a narrow exception lets you recover on `mcp_aql_read` in CRUDE mode or `mcp_aql` in single mode. Send `get_active_elements` with no arguments for the active summary. If authorized, send `deactivate_element` separately for the restricting element or its immediate owning ensemble in the active policy, with only its exact `element_name` and singular `element_type`. The exception does not cover expanded instructions, batches or extra inputs. Other permission checks still apply. See [scoped recovery](../security/architecture.md#66-gatekeeper-essential-operations).

Do not try to bypass the Gatekeeper. It is a security feature that protects the user's portfolio.

---

## Agent Execution

To execute an agent:

```json
mcp_aql_execute {
  "operation": "execute_agent",
  "params": {
    "element_name": "code-reviewer",
    "parameters": { "files": "src/index.ts", "review_type": "security" }
  }
}
```

During execution, record steps:

```json
mcp_aql_create {
  "operation": "record_execution_step",
  "params": {
    "element_name": "code-reviewer",
    "stepDescription": "Analyzed file structure",
    "outcome": "success",
    "findings": "Found 3 issues"
  }
}
```

Check execution state:

```json
mcp_aql_read { "operation": "get_execution_state", "params": { "element_name": "code-reviewer" } }
```

Complete the execution:

```json
mcp_aql_execute {
  "operation": "complete_execution",
  "params": {
    "element_name": "code-reviewer",
    "outcome": "success",
    "summary": "Review complete. 3 issues found and documented."
  }
}
```

---

## Memory Operations

Add entries to a memory element:

```json
mcp_aql_create {
  "operation": "addEntry",
  "params": {
    "element_name": "project-context",
    "content": "The user prefers TypeScript over JavaScript",
    "tags": ["preference", "language"]
  }
}
```

The response is a receipt containing `id`, `timestamp`, and `trustLevel`, plus an
optional `warning` when retention or an explicit `onFull: evict_oldest` policy
removed existing entries. Entry content is not echoed because new entries begin
as untrusted and are validated asynchronously before their trust level can be promoted.

---

## Templates

Render a template with variables:

```json
mcp_aql_read {
  "operation": "render",
  "params": {
    "element_name": "meeting-notes",
    "variables": {
      "meeting_title": "Sprint Review",
      "attendees": "Alice, Bob",
      "meeting_date": "2026-03-15"
    }
  }
}
```

---

## Community Collection

Browse and install community elements:

```json
mcp_aql_read { "operation": "browse_collection", "params": { "section": "library", "type": "personas" } }
mcp_aql_read { "operation": "search_collection", "params": { "query": "code review" } }
mcp_aql_create { "operation": "install_collection_content", "params": { "path": "library/personas/creative-writer.md" } }
```

Collection operations use their own parameter names, so follow these examples rather than `element_type`.

The `path` parameter is the full collection path from browse results. It starts with `library/`, then a plural type directory (`personas`, `skills`, `templates`, `agents`, `ensembles` or `memories`), then at least one more segment, such as `library/personas/writing/editor.md`. Memories end in `.yaml` or `.yml`. The other five types end in `.md`. A path in this form can still point to a file that does not exist.

---

## Integrations

When integrations are configured, connected REST APIs are available through MCP-AQL. List what a provider offers:

```json
mcp_aql_read { "operation": "list_integration_operations", "params": { "provider": "github" } }
```

Then call an operation:

```json
mcp_aql_execute { "operation": "integration_request", "params": { "provider": "github", "method": "GET", "path": "/user" } }
```

Use `introspect` for the other integration operations: `describe_integration_operation`, plus creating and updating specs and skills. Writes need the user's approval (see [Approving integration writes](#approving-integration-writes)).

`list_integration_operations` also reports a status for each generated skill: `current`, `outdated`, `legacy`, `edited` or `unreadable`. Listing only reports the status and changes nothing. The [upgrade guide](migration-from-legacy-tools.md#skill-statuses) explains what each status means and what to do about it.

---

## Additional Operations

These are commonly useful operations beyond the core CRUD and execution lifecycle:

### Querying with Filters

`query_elements` provides structured filtering by tags, category, author, and more — unlike `search_elements` which does text search:

```json
mcp_aql_read { "operation": "query_elements", "element_type": "skills", "params": { "filters": { "category": "development", "tags": ["security"] } } }
```

### Clearing Memory Entries

```json
mcp_aql_delete { "operation": "clear", "params": { "element_name": "session-notes" } }
```

### Validating an Element

```json
mcp_aql_read { "operation": "validate_element", "params": { "element_name": "my-persona", "element_type": "persona" } }
```

### Aborting Agent Execution

```json
mcp_aql_execute { "operation": "abort_execution", "params": { "element_name": "my-agent" } }
```

### Continuing Agent Execution

Use this request for a paused execution after recording at least one step. It is a resume call, not a step you need after every `execute_agent`.

```json
mcp_aql_execute { "operation": "continue_execution", "params": { "element_name": "my-agent", "parameters": { "pr_number": "12", "repo": "example" } } }
```

The `parameters` object holds the goal parameters you passed to `execute_agent`, here the `pr_number` and `repo` of the agent's goal template. Send them again when you resume. The result of the previous step goes in a separate field, `previousStepResult`, not in `parameters`.

### Reviewing Gathered Data

Replace `goal_abc123` with the `goalId` returned by `execute_agent`.

```json
mcp_aql_read { "operation": "get_gathered_data", "params": { "element_name": "my-agent", "goalId": "goal_abc123" } }
```

### Exporting and Importing Elements

```json
mcp_aql_read { "operation": "export_element", "params": { "element_name": "my-persona", "element_type": "persona" } }
mcp_aql_create { "operation": "import_element", "params": { "data": {"exportVersion": "1.0", "elementType": "skill", "elementName": "Proofread", "format": "json", "data": "{\"name\": \"Proofread\", \"description\": \"Review drafts\", \"content\": \"Check spelling and grammar.\"}"} } }
```

The outer `data` is an export package like the one `export_element` returns. Its `elementType` and `elementName` identify the element. Its inner `data` field holds the element itself as a JSON string, and the `name` in that string should match `elementName`.

The import fails if an element with that name already exists. Adding `overwrite: true` skips only the first check for an existing element, and the import still fails when the element exists. To import a separate copy, give it a new name in both places.

### Getting Extended Element Details

```json
mcp_aql_read { "operation": "get_element_details", "element_type": "skill", "params": { "element_name": "code-review" } }
```

---

## Important Rules

1. **Use snake_case for all parameter names**: `element_name`, `element_type`, not `elementName`
2. **Check introspection first** if you're unsure about an operation's parameters
3. **Respect the Gatekeeper**: If a request is refused or an integration write needs approval, tell the user — don't try to work around it
4. **Element names are case-sensitive**: Use exact names from `list_elements` results
5. **The `content` field is for the markdown body** of an element (instructions, methodology, reference material)
6. **The `description` field is a short summary** (one or two sentences)
7. **Agents use `goal` objects** with `template` and `parameters`, not plain string goals
8. **Memory content is append-only**: Use `addEntry` to add entries. You can use `edit_element` to update a memory's description, tags, or other metadata, but not its content/entries
9. **Ensembles activate multiple elements together**: Activating an ensemble activates all its member elements
10. **Backups are automatic**: The server creates backups before save and delete operations — you don't need to manage this
