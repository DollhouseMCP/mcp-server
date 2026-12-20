# DollhouseMCP

[![npm version](https://img.shields.io/npm/v/@dollhousemcp/mcp-server.svg)](#installation-options)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
[![MCP Compatible](https://img.shields.io/badge/MCP-Compatible-green)](https://modelcontextprotocol.io)
[![Core Build & Test](https://github.com/DollhouseMCP/mcp-server/actions/workflows/core-build-test.yml/badge.svg)](https://github.com/DollhouseMCP/mcp-server/actions/workflows/core-build-test.yml)
[![v2.1.0 Ubuntu unit tests, 22,796 passed](https://img.shields.io/badge/v2.1.0_Ubuntu_unit_tests-22%2C796_passed-brightgreen)](https://github.com/DollhouseMCP/mcp-server/actions/runs/49651275911)
[![GitHub Views](https://komarev.com/ghpvc/?username=DollhouseMCP&repo=mcp-server&label=Views&style=flat)](https://github.com/DollhouseMCP/mcp-server)

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=DollhouseMCP_mcp-server&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=DollhouseMCP_mcp-server)
[![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=DollhouseMCP_mcp-server&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=DollhouseMCP_mcp-server)
[![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=DollhouseMCP_mcp-server&metric=sqale_rating)](https://sonarcloud.io/summary/new_code?id=DollhouseMCP_mcp-server)
[![Reliability Rating](https://sonarcloud.io/api/project_badges/measure?project=DollhouseMCP_mcp-server&metric=reliability_rating)](https://sonarcloud.io/summary/new_code?id=DollhouseMCP_mcp-server)
[![Windows](https://img.shields.io/badge/Windows-✓-0078D4?logo=windows&logoColor=white)](https://github.com/DollhouseMCP/mcp-server/actions/workflows/core-build-test.yml)
[![macOS](https://img.shields.io/badge/macOS-✓-000000?logo=apple&logoColor=white)](https://github.com/DollhouseMCP/mcp-server/actions/workflows/core-build-test.yml)
[![Linux](https://img.shields.io/badge/Linux-✓-FCC624?logo=linux&logoColor=black)](https://github.com/DollhouseMCP/mcp-server/actions/workflows/core-build-test.yml)

<div align="center">
  <img src="docs/assets/dollhouse-logo.png" alt="DollhouseMCP" width="200" />

  **Open-source AI customization through modular elements.**

  [Website](https://dollhousemcp.com) · [Browse the Collection](https://dollhousemcp.github.io/collection/) · [NPM Package](https://www.npmjs.com/package/@dollhousemcp/mcp-server) · [Discord](https://discord.gg/bzY2tkT6rQ)
</div>

---

## How It Works

```text
 CREATE or EDIT                    PORTFOLIO                   ACTIVATE → USE
 ─────────────────────────────────────────────────────────────────────────────

 "Create a skill for            📁 Local portfolio            "Activate the Dollhouse
  writing blog posts"                                              Expert ensemble"
                                 Local starter elements
 "Edit the code review      ──▶  personas · skills ·       ──▶  Your AI now has
  persona to add security"       templates · agents ·           new behavior,
                                 memories · ensembles           capabilities, and
  persona · skill · template                                    permission policies
  agent · memory · ensemble      + everything you create
                                 + community installs
```

You can start with any of these actions.

- **Activate** a starter element from your portfolio — your AI immediately changes
- **Create** any element type (persona, skill, template, agent, memory, ensemble) by describing what you want in plain English
- **Edit** any existing element to refine it
- **Browse** the [community collection](https://dollhousemcp.github.io/collection/) and install elements made by other users

Your **portfolio** holds everything you create, edit or install. Keep it on your computer, [sync it to GitHub](docs/guides/portfolio-setup-guide.md) or work in a hosted account.

---

## Quick Start

> **DollhouseMCP v2.1.0 is available.** Read the [release notes](https://github.com/DollhouseMCP/mcp-server/releases/tag/v2.1.0). Upgrading from 2.0? [Back up your portfolio and check your upgrade](docs/guides/migrating-to-postgres-and-hosted.md) before switching versions. You can stay local or move a copy to a hosted account.
>
> For guided help, activate the [`dollhouse-migration-guide` ensemble](data/ensembles/dollhouse-migration-guide.md), then activate the [`dollhouse-upgrade-migration` skill](data/skills/dollhouse-upgrade-migration.md) to load the full walkthrough. The skill also works on its own. If either helper is missing, search the Collection by name with `search_collection_enhanced` or follow the guide’s manual copy instructions.

**Local installs require Node.js `^20.20.0 || >=22.22.0` and npm 10 or later.** Check `node --version` and `npm --version` first. Node 18 is no longer supported. For a remote connection, skip to [Hosted Console](#hosted-console-and-postgresql).

### Standalone setup in a browser

Run this in a terminal to open the local portfolio browser and setup wizard.

```bash
npx -y @dollhousemcp/mcp-server@2.1.0 --web
```

Use **Setup** to review detected clients and configure a local installation. See [permission hook support](#permission-hooks-and-companion-packages) for client-specific limits. The standalone web process runs without an MCP transport. Keep `--web` out of your client's launch arguments.

<div align="center">
  <img src="docs/assets/web-console-setup.png" alt="DollhouseMCP Web Console Setup" width="700" />

  *Setup for Claude Code with automatic updates on the Stable channel.*
</div>

### Local MCP over stdio

Your MCP client starts the server for you. In Claude Code, register it once with this command.

```bash
claude mcp add -s user dollhousemcp -- npx -y @dollhousemcp/mcp-server@2.1.0
```

For clients that use `mcpServers`, add the `dollhousemcp` entry to your existing configuration.

```json
{
  "mcpServers": {
    "dollhousemcp": {
      "command": "npx",
      "args": ["-y", "@dollhousemcp/mcp-server@2.1.0"]
    }
  }
}
```

Claude Desktop users can install the [v2.1.0 Desktop Extension](https://github.com/DollhouseMCP/mcp-server/releases/tag/v2.1.0) (`.mcpb`). For VS Code, Codex and other configuration formats, see the [client setup guide](docs/guides/quick-start.md).

To build your first element, try “Activate the welcome-to-the-dollhouse Dollhouse ensemble and help me create a weekly review template.”

Restart the client and ask “List my Dollhouse personas” or “Activate the Dollhouse debug-detective persona.” See [Portfolio](#portfolio) for local paths and starter elements.

### Hosted Console and PostgreSQL

1. Open your host's Console and sign in with GitHub OAuth or an email magic link, depending on what the host enables. You can manage your portfolio in the browser, export it from your account settings or delete your account.
2. In **Connect**, choose your client. Add the supplied Streamable HTTP URL under a separate connection name and complete OAuth in the browser. [Check the connection](docs/guides/hosted-client-connection.md) by listing elements through the hosted entry. No local server is required.

New hosted beta portfolios include **21 starter elements** across all six types. Local and hosted copies do not sync automatically.

**Bringing an existing portfolio?** In **Portfolio → Import portfolio**, choose a folder or portfolio export. [Preview import](docs/guides/migrating-to-postgres-and-hosted.md#path-b--hosted-dollhouse) sends the selection to the host. Review file-level diagnostics, conflicts and available storage before committing. Approve repairs and preview again, skip flagged files or explicitly consent to quarantine eligible items. Assistants cannot use quarantined content.

**Running a multi-tenant server?** Follow the [PostgreSQL deployment guide](docs/guides/deployment-configuration.md) and [authentication setup](docs/guides/auth-server-setup.md). Configure Streamable HTTP, `DOLLHOUSE_STORAGE_BACKEND=database` and OAuth on the server. Apply the release migrations before serving traffic. PostgreSQL enforces per-user isolation. Hosts can enable Stripe Checkout and the customer portal, with plan entitlements and storage quotas.

---

## Dollhouse Elements: Behavior, Capabilities, and Permissions

Dollhouse elements are modular building blocks that customize your AI. When you activate a Dollhouse element, you're not just changing a prompt — you're changing what tools the AI can access, what commands it can run, and what operations require your approval.

| Dollhouse Element | What It Does |
| --- | --- |
| **Dollhouse Personas** | Shape behavior, tone, expertise, and priorities. <br> Act as security principals with permission policies that control what the AI can do. |
| **Dollhouse Skills*** | Add discrete capabilities the AI can activate on demand. <br> Code review, data analysis, penetration testing, translation, and more. |
| **Dollhouse Templates** | Standardize outputs with variable substitution. <br> Reports, emails, briefs, documentation — consistent structure every time. Variables are auto-derived from `{{placeholder}}` tokens in content — no manual schema needed. |
| **Dollhouse Agents** | Execute multi-step goals autonomously. <br> State tracking, resilience policies, autonomy evaluation, and an execution lifecycle. |
| **Dollhouse Memories** | Persist structured context across sessions. <br> Facts, preferences, project state. Can auto-load on startup. |
| **Dollhouse Ensembles** | Bundle multiple elements into one activatable unit. <br> Activation strategies, conflict resolution, and coordinated permission policies. |

> **\*Skills Compatibility**
>
> Dollhouse Skills (introduced July 2025) predate the agent skills format later adopted by Claude/Anthropic. DollhouseMCP includes a built-in lossless bidirectional converter between the two formats.
>
> - **Import**: Convert agent skills → Dollhouse Skills via `convert_skill_format`. Once converted, they're first-class Dollhouse elements — combinable with Personas, Templates, and other Skills inside Ensembles, managed by Dollhouse Agents, and protected by Gatekeeper policies.
> - **Export**: Convert Dollhouse Skills → agent skills for platforms that don't have DollhouseMCP installed.
> - **Roundtrip**: The converter supports a lossless mode that preserves everything in both directions. A safe mode is also available that sanitizes potentially risky patterns during conversion.
>
> [Full Skills Converter documentation](docs/guides/skills-converter.md)

Local portfolios store elements as readable Markdown or YAML files. To distinguish them from built-in client features, include “Dollhouse” in your request, as in “Activate the Dollhouse code-review skill.”

---

## MCP-AQL: How Your AI Talks to DollhouseMCP

Most MCP servers expose dozens of individual tools, each consuming context tokens and forcing the LLM to pick the right one from a flat list. DollhouseMCP takes a different approach.

**MCP-AQL** (Model Context Protocol – **A**dvanced **A**gent **A**PI **A**dapter **Q**uery **L**anguage) organizes all operations into 5 semantic endpoints — **CRUDE**: Create, Read, Update, Delete, Execute. The A pulls quadruple duty: **A**dvanced query capabilities, **A**gent-first design, **A**PI consolidation, and **A**dapter layer to bridge other MCP servers and APIs to work directly with LLMs. Each endpoint groups operations by what they do to state, giving the LLM clear semantic signals about the consequences of each action:

| Endpoint | Purpose | Default behavior |
| --- | --- | --- |
| **Create** | Add new elements, install from collection, add memory entries | Confirmed by the server, no prompt to you |
| **Read** | List, search, get details, introspect, activate and deactivate elements, manage configuration | No confirmation needed |
| **Update** | Edit existing elements | Confirmed by the server, no prompt to you |
| **Delete** | Remove elements, clear entries | Confirmed by the server, no prompt to you |
| **Execute** | Run agents, manage execution lifecycle, confirm operations | Confirmed by the server, no prompt to you |

Nothing waits on you, and nothing is saved for later calls. A few operations have their own setting. The server's other checks and your client's prompts still apply.

### Why This Matters

- **Semantic clarity** — `mcp_aql_read` never creates, edits or deletes elements. It does carry activation and configuration operations, which change session or configuration state. `mcp_aql_delete` is always destructive.
- **Host-level permission control** — MCP clients like Claude Code can set different approval policies per endpoint (for example, require confirmation for deletes).
- **Progressive disclosure through introspection** — The LLM starts with just 5 tool endpoints. It discovers operations, parameters, element formats, and usage examples at runtime by asking the server:

  ```json
  { "operation": "introspect", "params": { "query": "operations" } }
  { "operation": "introspect", "params": { "query": "format", "name": "persona" } }
  ```

  This is progressive disclosure built into the protocol — the LLM only loads what it needs, when it needs it. Unlike client-side solutions that require special harness support (like Claude Code's deferred tool loading), MCP-AQL's introspection works on any MCP client because it's just a standard tool call that returns structured data. No fancy client features required. The server describes itself.

  Elements use the same principle: YAML frontmatter provides metadata for quick scanning, full markdown content loads only when activated. The LLM can list 200 elements at a glance and deep-dive into the ones it needs.

- **Token efficiency** — The five endpoint tool definitions take about 4,600 tokens. Single mode has one tool, and its definition takes about 900. These are the sizes of the tool definitions, measured with the `cl100k_base` tokenizer. Your client's own accounting may differ.

> [Full MCP-AQL documentation](docs/architecture/mcp-aql/README.md) — protocol design, CRUDE pattern rationale, introspection system, endpoint modes, and debugging.

---

## The Gatekeeper: Elements Control Permissions

Every MCP-AQL operation passes through the Gatekeeper — a server-side permission system that Dollhouse elements directly control. When you activate a Dollhouse Persona, Skill, or Ensemble, its permission policies take effect immediately.

```text
 Example: Activate an analyst persona with operation denials

 ┌─────────────────────────────────────────────────────────────────┐
 │  Persona: analyst                                               │
 │                                                                 │
 │  gatekeeper:                                                    │
 │    allow:  [list_elements, search, get_element, introspect]     │
 │    deny:   [create_element, edit_element, delete_element,       │
 │             execute_agent, confirm_operation]                    │
 └─────────────────────────────────────────────────────────────────┘
```

While this persona is active, the server refuses the five operations in `deny`. The operations in `allow` are approved without a confirmation step, and everything else follows its usual rules.

**This works even if the MCP client has "Always Allow" enabled.** The Gatekeeper runs server-side — after the client approves the tool call, the Gatekeeper still enforces the active element's policies. A deny from any active element cannot be overridden by the LLM or the client.

Gatekeeper distinguishes between operations and external tools.

- `allow` / `confirm` / `deny` are for MCP-AQL operation names like `list_elements`, `edit_element`, `delete_element`, and `execute_agent`
- `externalRestrictions` is for external tool and hook patterns like `Read:*`, `Edit:*`, `Bash:git status*`, and `Bash:rm *`

### How Policy Resolution Works

```text
 deny  >  scope restriction  >  confirm  >  allow  >  route default
 (highest priority)                              (lowest priority)
```

1. **Element deny** — blocked by default, with a narrow local operator exception for some queries
2. **Scope restriction** — an element's `scopeRestrictions` can block an operation based on the element type it targets
3. **Element confirm** — marks the operation for confirmation even where the route default would not require one. The server supplies that confirmation itself, so the request still goes ahead
4. **Element allow** — skips the confirmation step for an operation that would otherwise be confirmed. It cannot lift the protection on operations such as `delete_element` and `execute_agent`
5. **Route default** — the endpoint's built-in behavior from the table above

For an ordinary call, the caller cannot tell a `confirm` entry from an `allow` entry. Only the server's logs show the difference. A `confirm` entry is therefore not a human veto, so use `deny` to block an operation. Integration requests are the exception: a `confirm` rule on an integration request requires approval of that exact request.

Policies stack across all active elements. If one persona allows an operation but another denies it, deny wins. This lets you compose elements with confidence — a security-focused persona can lock down operations while a skill adds capabilities.

### What This Means in Practice

- **Activate the analyst persona** → the server refuses the five operations in its `deny` list, including `confirm_operation` calls sent directly
- **Activate a security analyst ensemble** → `delete_element` and `rm -rf *` are denied, but code review tools work normally
- **Deactivate a restrictive element** → its policies stop applying. Other active policies still apply.
- **Blocked confirmations** → `deny: ['confirm_operation']` stops direct `confirm_operation` calls. See [local approvals and recovery](#local-approvals-and-recovery).

### Local approvals and recovery

If an active element denies `confirm_operation`, direct calls to it fail, and the error names the element. Ordinary calls still follow their own rules. You lose two things. You cannot record an approval through `confirm_operation`, which also clears matching recent agent blocks. And the one-time local override for denied `list_elements`, `search_elements` and `query_elements` requests is unavailable. You can still deactivate the element if you are authorized, and `release_deadlock` still works after verification.

On local stdio, call `verify_challenge` with just `challenge_id` to request approval for a blocked action. If active policies have locked the session, call `release_deadlock` without arguments to request deactivation of all active elements in that session. Both open a native desktop dialog and reject inline `code`.

Over SSH or without a graphical desktop, follow [headless deadlock relief](docs/security/deadlock-relief-flow.md#headless-stdio). For an individual Danger Zone agent block on the file backend, use the [offline single-block recovery guide](docs/guides/dangerzone-offline-single-block-recovery.md).

### Permission hooks and companion packages

Gatekeeper checks MCP-AQL operations on the server. Optional local hooks extend policy checks to tools that your coding client runs directly. The **local setup wizard** supports these clients.

| Client | Native permission hooks in v2.1.0 |
| --- | --- |
| Claude Code | Full support through `PreToolUse` |
| Cursor | Partial support through `preToolUse` |
| VS Code | Partial support through `PreToolUse` with tool name mapping |
| Codex | Partial support for Bash only |
| Gemini CLI | Partial support through `BeforeTool`. Confirmation requests become denials. |
| Windsurf | Partial support for commands and MCP calls. Confirmation requests become blocks. |
| Cline, LM Studio, Claude Desktop | MCP setup only. The wizard does not configure native hooks. |

The server uses [`@dollhousemcp/safety`](packages/safety/README.md) for safety tiers, verification challenges and desktop dialogs. It also ships the `dollhouse-hooks` CLI for [hosted permission hooks](docs/architecture/hosted-permission-hooks.md). With the server’s binaries on your path, run `dollhouse-hooks setup` to register local tools or `dollhouse-hooks status` to inspect registrations. The CLI also supports Antigravity and recognizes Grok Build as Cursor.

The standalone [`@dollhousemcp/hooks` package](packages/hooks/README.md) is in this repository. Its separate npm publication is pending as of v2.1.0.

> [Gatekeeper documentation](docs/security/gatekeeper-confirmation-model.md) — confirmation flows, element policy syntax, sandbox model, external tool restrictions, and the session-allow problem.

---

## Portfolio

A fresh local stdio install starts with **51 bundled elements** in `~/DollhouseMCP/users/local-user/portfolio/` (under your user profile on Windows). The server checks SHA-256 hashes against [`data/HASHES.json`](data/HASHES.json) before trusting bundled content.

| Personas | Skills | Templates | Agents | Memories | Ensembles |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 7 | 12 | 9 | 7 | 7 | 9 |

Upgrades keep existing flat portfolios in `~/.dollhouse/portfolio/` and preserve your edits and deletions. You can work with local elements offline without an account. For guided help, activate the [`dollhouse-expert-suite` ensemble](data/ensembles/dollhouse-expert-suite.md).

Ask your local client to “open the portfolio browser” (`open_portfolio_browser`).

<div align="center">
  <img src="docs/assets/portfolio-browser.png" alt="Portfolio Browser with the local portfolio selected and filters for all six element types" width="700" />

  *Filter your local portfolio by element type or browse the community Collection.*
</div>

- **Local-first** — Everything works offline. No account required.
- **Guided setup** starts with the **welcome-to-the-dollhouse** ensemble. Its **element-builder** skill helps you create and test one element. Use **ensemble-builder** to combine it with elements in your portfolio.
- **GitHub sync** — Optionally back up your portfolio to a GitHub repository and share elements with others.
- **Community Collection** — [Browse the collection](https://dollhousemcp.github.io/collection/) to see what's available, then install elements directly from your AI. Or [submit your own](https://github.com/DollhouseMCP/collection).

> [GitHub Portfolio Sync Guide](docs/guides/portfolio-setup-guide.md) — back up to GitHub, sync between machines, submit to the community.

---

## Dollhouse Agent Execution

Dollhouse Agents don't just run — every step passes through the MCP server, back to the LLM, and through the Gatekeeper. The LLM makes semantic decisions; the server handles programmatic enforcement. Neither side operates alone.

```text
 ┌───────────────┐
 │   HUMAN       │
 │  (optional)   │◄──── LLM asks for guidance
 │               │      when autonomy evaluator
 │ Approve, deny,│      says "pause"
 │ or guide      │
 └───────┬───────┘
         │ responds to LLM
         ▼
 ┌─────────────┐     ┌─────────────────────────────┐     ┌─────────────┐
 │             │     │  DollhouseMCP MCP Server     │     │             │
 │    LLM      │────▶│                              │────▶│    LLM      │
 │             │     │  1. Gatekeeper checks policy  │     │             │
 │  Decides    │     │  2. Autonomy Evaluator scores │     │  Records    │
 │  next       │     │  3. Danger Zone enforcement   │     │  step and   │
 │  action     │     │  4. Execute or block          │     │  continues  │
 │             │     │  5. Return result + autonomy  │     │  or pauses  │
 │             │◀────│     guidance to LLM           │◀────│             │
 └─────────────┘     └─────────────────────────────┘     └─────────────┘
        │                                                       │
        └──────────────── repeats every step ───────────────────┘
```

The server checks and records each step.

- **Gatekeeper** checks every operation against active element policies — deny, confirm, or allow
- **Autonomy Evaluator** scores whether the agent should continue autonomously or pause for human input
- **Danger Zone** enforces hard blocks on high-risk operations (file deletion, external API calls, system commands)
- **Step recording** creates an audit trail of every decision and outcome
- **The LLM receives autonomy guidance** with each response — continue, pause, or escalate — so it never operates unmonitored

This means a Dollhouse Agent can't silently escalate. Every action is visible, every step is evaluated, and active element policies are enforced throughout the entire execution.

> **Platform note**: The agentic loop relies on the LLM making sequential MCP tool calls and interpreting structured responses — standard MCP behavior. It has been tested extensively on Claude Code and the DollhouseMCP Bridge. The server-side enforcement (Gatekeeper, Danger Zone, step recording) is platform-independent. The LLM's ability to follow autonomy guidance (continue/pause/escalate) depends on the LLM's capability to interpret structured tool responses, which may vary across platforms.
>
> [Full Agent Execution documentation](docs/guides/agent-execution.md) — the agentic loop, security enforcement, human-in-the-loop control, agent composition, resilience policies, and execution lifecycle operations.

---

## More Features

- **Batch Operations** — Execute multiple operations in a single MCP-AQL request for efficient workflows
- **Activation Persistence** — Elements activated in a session are restored on server restart. No re-activation needed.
- **Universal Backup** — Built-in backup service for portfolio elements with restore capability
- **Cache Memory Budget** — Configurable memory budget for collection and index caches to control resource usage
- **NLP Discovery** — Jaccard similarity and Shannon entropy scoring for intelligent element search and discovery
- **Cross-Element Relationships** — GraphRAG-style mapping between elements for finding related content
- **Security Hardened** — Input sanitization, path traversal prevention, YAML injection protection, file locking, DOMPurify sanitization, content validation against hundreds of attack vectors. [Security docs](docs/security/README.md)
- **Cross-Platform** — Tested on Windows, macOS, and Linux

---

## Installation Options

The [Quick Start](#quick-start) above covers the fastest path. For more control:

### Local Install (Recommended for Multiple Configs)

```bash
mkdir -p ~/mcp-servers && cd ~/mcp-servers
npm install @dollhousemcp/mcp-server
```

Then point your MCP client at `node <path>/node_modules/@dollhousemcp/mcp-server/dist/index.js`.

### MCP-AQL Endpoint Modes

| Mode | Endpoints | Tokens | Env Variable | Best For |
| --- | --- | --- | --- | --- |
| **CRUDE** (default) | 5 | ~4,600 | `MCP_AQL_ENDPOINT_MODE=crude` | Most users. Semantic grouping with host-level permission control |
| **Single** | 1 | ~900 | `MCP_AQL_ENDPOINT_MODE=single` | Multi-server setups with constrained context windows |

### Common Configuration

Operator settings and per-user preferences have separate stores. The database backend keeps them in PostgreSQL. On first local stdio startup with empty stores, the server copies legacy settings into JSON files in the [state directory](docs/guides/migrating-to-postgres-and-hosted.md#where-settings-live). Later changes leave `~/.dollhouse/config.yml` untouched. The state directory can differ from the portfolio directory.

| Variable | Default | Description |
| --- | --- | --- |
| `MCP_AQL_ENDPOINT_MODE` | `crude` | Endpoint mode: `crude`, `single` |
| `DOLLHOUSE_PORTFOLIO_DIR` | Detected from install layout | Custom portfolio root |
| `DOLLHOUSE_STATE_DIR` | Platform-specific | Use an absolute path to override the local state directory (for example, the expanded path to `~/.dollhouse/state/`). |
| `DOLLHOUSE_CONFIG_STRICT_PATHS` | `true` | Reject unknown paths in `dollhouse_config set`. Check spelling against the [config schema](docs/reference/config-schema.md). |
| `GITHUB_TOKEN` | — | Personal access token for GitHub operations |

> [Full environment variable reference](docs/guides/environment-variables.md) · [MCP client setup for other platforms](docs/guides/mcp-client-setup.md)

---

## Documentation

| Guide | Description |
| --- | --- |
| [Quick Start Guide](docs/guides/quick-start.md) | Platform-specific install for Claude Code, Desktop, Cursor, Gemini, Codex, local LLMs |
| [Upgrading to v2.1.0](docs/guides/migrating-to-postgres-and-hosted.md) | Backups, settings, local upgrades, hosted import and rollback |
| [Hosted client connection](docs/guides/hosted-client-connection.md) | Connect an MCP client through the Console and verify the session |
| [Deployment configuration](docs/guides/deployment-configuration.md) | Streamable HTTP, PostgreSQL and multi-user isolation |
| [Console setup checks](docs/guides/console-setup-checks.md) | Verify the hosted configuration and database migrations |
| [Public Beta Onboarding](docs/guides/public-beta-onboarding.md) | Install to first persona in 10 minutes |
| [LLM Quick Reference](docs/guides/llm-quick-reference.md) | Operation cheat sheet written for AI assistants |
| [MCP-AQL Architecture](docs/architecture/mcp-aql/README.md) | CRUDE protocol, introspection, endpoint modes |
| [Gatekeeper Security Model](docs/security/gatekeeper-confirmation-model.md) | Permission layers, element policies, sandbox model |
| [Deadlock relief](docs/security/deadlock-relief-flow.md) | Recover a session on a desktop or over SSH |
| [Offline single-block recovery](docs/guides/dangerzone-offline-single-block-recovery.md) | Recover a single blocked agent on the file backend |
| [Hosted permission hooks](docs/architecture/hosted-permission-hooks.md) | Register local coding tools with a hosted account |
| [GitHub Portfolio Sync](docs/guides/portfolio-setup-guide.md) | Back up to GitHub, sync between machines, community submission |
| [Memory System](docs/guides/memory-system.md) | Persistent context storage and retrieval |
| [Skills Converter](docs/guides/skills-converter.md) | Bidirectional agent skills conversion |
| [Agent Execution](docs/guides/agent-execution.md) | Agentic loop, security enforcement, human-in-the-loop, composition |
| [Architecture Overview](docs/architecture/overview.md) | System design, DI container, data flow |
| [Security](docs/security/README.md) | Threat model, testing, and vulnerability reporting |
| [API Reference](docs/reference/api-reference.md) | Complete MCP tool catalog and payload schemas |
| [Upgrading from discrete mode](docs/guides/migration-from-legacy-tools.md) | Request changes, permissions and rollback |
| [V2 Migration Guide](docs/guides/v2-migration-guide.md) | Upgrading from v1.x |
| [Troubleshooting](docs/guides/troubleshooting.md) | Common issues and solutions |

---

## Contributing

We welcome contributions — bug reports, feature requests, documentation, code, and community elements.

```bash
git clone https://github.com/DollhouseMCP/mcp-server.git
cd mcp-server
npm install && npm run build && npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development workflow, branch strategy, and code style guide.

---

## Community

- [GitHub Discussions](https://github.com/DollhouseMCP/mcp-server/discussions) — Questions, ideas, and showcase
- [GitHub Issues](https://github.com/DollhouseMCP/mcp-server/issues) — Bug reports and feature requests
- [Discord](https://discord.gg/bzY2tkT6rQ) — Real-time chat
- [Browse the Collection](https://dollhousemcp.github.io/collection/) — Community-contributed Dollhouse elements you can install
- [Collection Repository](https://github.com/DollhouseMCP/collection) — Source repo for submissions and contributions

---

## License

[AGPL-3.0-or-later](LICENSE) — free to use, modify, and distribute. Network use requires source disclosure. See [LICENSE](LICENSE) for full terms.

---

Copyright 2024-2026 Mick Darling / DollhouseMCP
