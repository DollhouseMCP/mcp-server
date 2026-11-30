#!/bin/bash
# Antigravity PreToolUse adapter. No command arguments are executed by this hook.
# Its ten-second host deadline includes normalization and port discovery; make
# one bounded HTTP attempt so an outage can still return explicit allow JSON.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_DIR="$HOME/.dollhouse/run"
# shellcheck disable=SC2034 # Used by permission-port-discovery.sh.
PORT_FILE="$RUN_DIR/permission-server.port"
# shellcheck disable=SC1091 # Installed beside this wrapper.
source "$SCRIPT_DIR/permission-hook-config.sh"
# shellcheck disable=SC1091 # Installed beside this wrapper.
source "$SCRIPT_DIR/permission-port-discovery.sh"
permission_hook_load_runtime_config

debug() { return 0; } # The port helper must not put diagnostics on stdout.
allow() { printf '%s\n' '{"decision":"allow"}'; }

INPUT=$(cat)
PAYLOAD=$(jq -sce --arg env_session_id "${DOLLHOUSE_SESSION_ID:-}" '
  select(length == 1) | .[0]
  | def record: type == "object";
  select(record and .hookEventName == "PreToolUse")
  | . as $root
  | .toolCall | select(record and (.name | type == "string") and (.name | length > 0))
  | .name as $name | (.args // {}) as $args
  | select($args | record)
  | (if $name == "run_command" then
       select(($args.CommandLine | type) == "string")
       | {tool_name: "Bash", input: {command: $args.CommandLine}}
     elif (["edit_file", "write_file", "read_file"] | index($name)) != null then
       select(($args.Path | type) == "string")
       | {tool_name: ({edit_file: "Edit", write_file: "Write", read_file: "Read"}[$name]),
        input: ($args + {file_path: $args.Path})}
     elif $name == "call_mcp_tool" then
       ($args.toolName // $args.tool_name // $args.name // $args.ToolName) as $tool
       | ($args.serverName // $args.server_name // $args.ServerName) as $server
       | select(($tool | type) == "string" and ($tool | length) > 0)
       | {tool_name: (if ($tool | startswith("mcp__")) then $tool
                       elif ($server | type) == "string" and ($server | length) > 0 then "mcp__" + $server + "__" + $tool
                       else $tool end),
          input: ($args.arguments // $args.args // $args.Arguments // {})}
     else {tool_name: $name, input: $args} end)
  | select(.input | record)
  | . + {platform: "antigravity"}
  + (if ($env_session_id | length) > 0 then {session_id: $env_session_id}
     elif ($root.conversationId | type) == "string" and ($root.conversationId | length) > 0 then {session_id: $root.conversationId}
     else {} end)
  + (if ($root.cwd | type) == "string" then {cwd: $root.cwd} else {} end)
  + (if ($root.modelName | type) == "string" then {model: $root.modelName} else {} end)
  + (if ($root.toolCall.id | type) == "string" then {tool_use_id: $root.toolCall.id} else {} end)
' <<< "$INPUT" 2>/dev/null) || { allow; exit 0; }

AUTHORITY=$(jq -r '.hosts.antigravity.mode // .defaultMode // "shared"' "$RUN_DIR/permission-authority.json" 2>/dev/null)
if [[ "$AUTHORITY" == "off" ]]; then allow; exit 0; fi
if ! PORT=$(resolve_permission_port); then allow; exit 0; fi

# Leave at least half of the host's ten-second deadline for local processing.
TIMEOUT="$INITIAL_TIMEOUT"
if (( TIMEOUT > 5 )); then TIMEOUT=5; fi
RESPONSE=$(curl -fsS --connect-timeout "$TIMEOUT" --max-time "$TIMEOUT" \
  -H 'Content-Type: application/json' --data-binary "$PAYLOAD" \
  "http://127.0.0.1:$PORT/api/evaluate_permission" 2>/dev/null) || { allow; exit 0; }

RESULT=$(jq -sce '
  select(length == 1) | .[0]
  | select(type == "object")
  | select(.decision == "allow" or .decision == "deny" or .decision == "ask" or .decision == "force_ask")
  | select(.reason == null or (.reason | type) == "string")
  | {decision} + (if (.reason | type) == "string" then {reason} else {} end)
' <<< "$RESPONSE" 2>/dev/null) || { allow; exit 0; }
printf '%s\n' "$RESULT"
