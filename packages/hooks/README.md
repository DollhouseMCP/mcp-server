# @dollhousemcp/hooks

`dollhouse-hooks` installs and inspects DollhouseMCP Gatekeeper permission hooks for local AI coding tools. Approve your device in the [DollhouseMCP Console](https://mcp.dollhousemcp.com) so your tools can check actions such as shell commands and file edits against your hosted rules.

## Quick start

Run this on the computer where you use your coding tools. No global install is required.

```sh
npx -y @dollhousemcp/hooks setup
```

1. **Choose your tools.** Press Enter to accept all detected tools, or enter numbers such as `1,3` to toggle selections.
2. **Approve the device.** Setup prints a code and opens your browser. Sign in to the Console, check the code, device name and tools, then select **Approve Hooks on This Device**.
3. **Verify the installation.** Setup registers a local wrapper and saves a private profile for each selected tool. Run the command below and look for **✓** under **Installed** for those tools.

```sh
npx -y @dollhousemcp/hooks status
```

If you prefer a global install, run `npm install -g @dollhousemcp/hooks` and then `dollhouse-hooks setup`.

## Requirements

Use **Node.js 18+** with `bash`, `jq` and `curl` on your `PATH`. Install any missing commands before running setup.

- **macOS** — `brew install bash jq curl`
- **Debian / Ubuntu** — `sudo apt install bash jq curl`
- **Windows** — Install the missing tools and add them to `PATH` in the terminal where you run setup.

## Supported AI coding tools

Setup checks for the paths below. Any one match is enough. Names are case-insensitive. Quote names that contain spaces.

| AI coding tool | `--platform` names and aliases | Auto-detection paths | `--high-risk-only` |
| --- | --- | --- | --- |
| Claude Code | `claude-code`, `claude_code` | `~/.claude` | Yes |
| Codex CLI | `codex`, `codex-cli`, `codex-mcp-client` | `~/.codex` | No |
| Grok Build (Cursor) | `cursor`, `grok-build`, `grok` | `~/.cursor`, `~/.grok` | No |
| VS Code | `vscode`, `copilot`, `visual-studio-code`, `visual studio code`, `visual studio code - insiders`, `code - oss` | `~/.copilot` or the Code user directory below | Yes |
| Windsurf | `windsurf`, `devin`, `devin-desktop` | `~/.codeium/windsurf`, `~/.windsurf`, `~/.devin` | No |
| Gemini CLI | `gemini`, `gemini-cli`, `gemini-cli-mcp-client` | `~/.gemini` | No |
| Antigravity | `antigravity`, `antigravity-client`, `antigravity-cli` | `~/.gemini/antigravity`, `~/.antigravity`, `~/.gemini/config/hooks.json` | No |
| Custom (Standard PreToolUse) | `custom`, `generic` | Explicit opt-in only | No |

**VS Code** uses `~/Library/Application Support/Code/User` on macOS, `~/.config/Code/User` on Linux and `%APPDATA%\Code\User` on Windows (falling back to `~/AppData/Roaming/Code/User` if `APPDATA` is unset).

For **Grok Build (Cursor)**, setup writes `~/.cursor/hooks.json` for the Agents Window. If `~/.grok` exists, it also writes a command hook to `~/.grok/hooks/dollhouse-gatekeeper.json`. Both registrations share one `cursor` installation.

## Claude Code recovery after compaction

Claude Code setup adds a synchronous `SessionStart` command with the `compact` matcher alongside `PreToolUse`. After a committed compaction, it checks the transcript for the boundary ID and asks the live local DollhouseMCP server for the active elements. Both processes need the same `CLAUDE_CODE_SESSION_ID` and runtime directory.

Claude receives up to 4 KiB of JSON containing the policy revision, permitted element IDs, types, versions and a recovery instruction when policy allows. The hook skips repeat deliveries for the same session, boundary and revision. It stores only digests of the last 128 deliveries per session. It never replays transcript text, tool results or approvals.

If the boundary or local session cannot be verified, Claude receives a stale-context notice. Check that the local server is connected and run `dollhouse-hooks status` to check the installed files and registrations. A hosted permission profile alone cannot provide recovery.

To remove both managed Claude commands while keeping your other hooks, run `dollhouse-hooks uninstall --platform claude-code`.

## Other tools (Custom / Standard PreToolUse)

Custom setup requires `@dollhousemcp/hooks` **> 0.1.1**. Maintainers should publish a version supporting both `--platform custom` and `--platform generic` before or alongside promotion of the Console setup hint to `beta` or `main`.

```sh
npx -y @dollhousemcp/hooks setup --platform custom --device-label "Example agent"
```

Use `custom` or `generic` for a tool that can run a command before each action. Approve the device, register the printed wrapper command in your tool and run the printed smoke test. Setup leaves editor settings alone.

- **Policy sessions** require a live, verified MCP connection for your account by default. The MCP client names `custom` and `generic` both map to `custom`. For direct HTTPS requests, omit `platform` or send `custom`. The hosted route rejects `"platform":"generic"`.
- **Shell commands** match static Bash rules only when the tool name is exactly `Bash`. Map `bash` or `shell` to `Bash` with a `command` argument, or define explicit rules for those names. Otherwise they follow the unknown-tool path.
- **Optional metadata** can leave your machine. The wrapper forwards top-level `cwd`, `model`, `turn_id`, `tool_use_id` and `transcript_path`. The hosted route accepts and ignores these fields. It evaluates `tool_name` and `input` for the authenticated installation. Omit session IDs from direct calls.

For the JSON formats, manual installation, direct HTTPS calls and how to handle `allow`, `deny` and `ask`, see the [v1 hook wire contract](https://github.com/DollhouseMCP/mcp-server/blob/main/docs/reference/hook-wire-contract.md).

## Commands and options

### `setup` (default)

Running `dollhouse-hooks` with no command starts setup. In a non-interactive terminal, setup selects all eligible detected tools unless you specify `--platform`.

| Option | What it does |
| --- | --- |
| `--endpoint <HTTPS_ORIGIN>` | Sets the Console origin. Defaults to `https://mcp.dollhousemcp.com`. Omit the API path. |
| `--platform <HOSTS>` | Skips detection and the selection prompt. Pass one name or a comma-separated list. Aliases for the same tool count once. |
| `--high-risk-only` | Applies the preset below. Only Claude Code and VS Code appear during detection. Selecting other tools explicitly gives an error. |
| `--no-open` | Prints the verification URL and code without launching a browser. Approval is still required. |
| `--device-label <LABEL>` | Sets the device name shown for approval. Use 1–120 visible characters. Defaults to your hostname. |

The high-risk preset matches `Bash`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `WebFetch` and `mcp__.*`. It skips calls such as `Read`.

**Choose specific tools**

```sh
npx -y @dollhousemcp/hooks setup --platform claude-code,codex
```

**Connect to the Beta Console**

```sh
npx -y @dollhousemcp/hooks setup --endpoint https://beta.dollhousemcp.com
```

**Set up VS Code over SSH and approve from another device**

```sh
npx -y @dollhousemcp/hooks setup --platform vscode --no-open --device-label "Remote workstation"
```

### `status`

`dollhouse-hooks status` checks local settings and profiles for all platforms. It takes no options and makes no request to the Console. For Custom, it checks the executable wrapper and valid, non-revoked profile only.

| Column | Meaning |
| --- | --- |
| AI coding tool | The tool whose settings the CLI checked. |
| Mode | `remote` for hosted evaluation or `local` for a local profile. |
| Endpoint | The remote evaluation URL. Local profiles show `—`. |
| Installation ID | The profile’s UUID. For hosted hooks, you can match it to an installation in the Console. |
| Installed | ✓ if the wrapper is executable, registration checks pass and the local profile is valid and has not been marked revoked. Otherwise ✗. |

A dash (`—`) means the field is unavailable. A checkmark confirms local setup only. By default, hosted evaluation also needs an active DollhouseMCP session for that tool.

### `install` (advanced / manual setup)

In the Console, open **Connect → Local Hooks → Step 3 — Advanced: Manual token setup**. Choose one tool and select **Generate Setup Token & Command**. Run the generated command in an interactive terminal.

```text
dollhouse-hooks install --platform HOST --endpoint HTTPS_URL --installation-id UUID [--high-risk-only]
```

Use the full evaluation URL ending in `/hooks/v1/evaluate` and the installation UUID supplied by the Console. Paste the one-time token at the hidden prompt within 60 seconds.

### `companion token`

Use this on a bridge host to send alerts to your Companion devices. For a browser-only flow, open **Integrations → Companion** in the Web Console.

Sign in to the target Console. Supply its `dh_session` and matching `dh_csrf` cookie values through `DOLLHOUSE_CONSOLE_SESSION` and `DOLLHOUSE_CONSOLE_CSRF` in a private environment. These grant access to your account. Keep them out of command arguments, shell history and bridge configuration. Hook installation profiles only authorize hook evaluation.

Replace the example origin with the Console you signed in to. The default is `https://mcp.dollhousemcp.com`. HTTP is accepted only for `localhost` and `127.0.0.1`.

```sh
console=https://beta.dollhousemcp.com
dollhouse-hooks companion token mint --endpoint "$console" --label "Ops bridge" --source zulip --expires-days 30
dollhouse-hooks companion token list --endpoint "$console" --json
dollhouse-hooks companion token revoke TOKEN_ID --endpoint "$console"
unset DOLLHOUSE_CONSOLE_SESSION DOLLHOUSE_CONSOLE_CSRF
```

Choose `zulip`, `agent`, `webhook`, or `dollhouse` to limit the source. Use `--source dollhouse` for core system alerts. Use `generic` for all sources. Expiration is 1–365 days and defaults to 30. Mint prints the token once. Save it as `DOLLHOUSE_COMPANION_INGEST_TOKEN` in the bridge’s secret manager. List shows active metadata only. Omit `--json` for a table.

- **Pipelines** can add `--quiet` to mint for just the token and a newline on stdout.
- **macOS** can add `--keychain` to store the token under service `DollhouseMCP.Companion` and the token ID as account. `--keychain-service my.bridge` selects a custom service and implies Keychain storage. This mode prints only the storage location and cannot be combined with `--quiet`.

### Help and version

- `dollhouse-hooks --help` or `dollhouse-hooks -h` prints usage.
- `dollhouse-hooks --version` prints the installed CLI version.

## Security and privacy

- **Device approval** uses HTTPS with certificate verification. Setup rejects plaintext HTTP and any verification or installation URL from a different origin.
- **Hook tokens** stay out of command arguments and shell history. Device setup receives them directly. Manual installation reads the token at the hidden prompt. `status` never prints tokens.
- **Private profiles** contain tokens. To change the directory for `hook-config-<host>.json`, set `DOLLHOUSE_RUN_DIR` for both the CLI and your coding tools. On Unix, setup uses `0700` when creating `~/.dollhouse/run/`. An existing `0755` directory is acceptable if you own it and neither group nor others can write to it. Profile files must belong to you and have mode `0600`. The reader checks ownership and opens profiles without following symlinks.
- **Hosted checks** can send shell commands, file paths and tool arguments to Gatekeeper. The wrapper removes fields such as `Write.content`, `Edit.old_string` and `Edit.new_string` before sending the request.

## Troubleshooting

- **Missing `bash`, `jq` or `curl`?** Follow the [installation hints](#requirements) and check that each command runs with `--version` in the same terminal.
- **No supported tools detected?** Specify a tool directly, for example `npx -y @dollhousemcp/hooks setup --platform codex`.
- **No browser on the machine?** Run setup with `--no-open`, leave the terminal running and open the printed URL in a browser where you can sign in.
- **Request denied, expired or already claimed?** Run `setup` again and approve the new code after checking the device and tools.
- **Installation incomplete?** Run `npx -y @dollhousemcp/hooks status`. Check the hook settings for any selected tool marked ✗ before retrying.

## Local model integrity audit

Reinstall the Claude Code wrapper to collect new model alerts during `PreToolUse`. The audit command also works offline without installation or a token.

```sh
dollhouse-hooks integrity --recent
dollhouse-hooks integrity --recent 12 --json
dollhouse-hooks integrity --check /path/to/session.jsonl
```

`--recent` scans session files modified within 48 hours by default under `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`. The session column is a local path fingerprint. Each row shows the model, effort, request count, masked experiment arm, percentage of zero-thinking samples, median thinking tokens, thinking tokens per second, warm first-thinking latency in milliseconds, percentage of requests with parallel tools and anomaly keys. Missing metrics appear as dashes or JSON null. Offline reads leave live checkpoints unchanged.

See the [wire contract](../../docs/reference/hook-wire-contract.md#optional-claude-code-model-integrity-reports) for privacy limits, timing and thresholds.

## License and links

[AGPL-3.0-or-later](https://github.com/DollhouseMCP/mcp-server/blob/main/LICENSE) with [LICENSE-ADDITIONAL-TERMS.md](https://github.com/DollhouseMCP/mcp-server/blob/main/LICENSE-ADDITIONAL-TERMS.md).

[Console](https://mcp.dollhousemcp.com) · [Source code](https://github.com/DollhouseMCP/mcp-server) · [Report an issue](https://github.com/DollhouseMCP/mcp-server/issues)
