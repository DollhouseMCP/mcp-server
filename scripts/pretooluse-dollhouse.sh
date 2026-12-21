#!/bin/bash
# pretooluse-dollhouse.sh — PreToolUse hook for DollhouseMCP permission evaluation
#
# Routes permission checks through DollhouseMCP's evaluate_permission endpoint.
# The DollhouseMCP web server runs alongside the MCP stdio server on a dynamic port.
# Port discovery via ~/.dollhouse/run/permission-server.port
#
# Input:  JSON on stdin. Claude Code uses { tool_name, tool_input }.
#         Other clients may expose { toolName, toolInput } or { tool, input }.
# Output: JSON on stdout (platform-specific hook response; Claude Code expects
# hookSpecificOutput.permissionDecision for PreToolUse)
#
# If permission evaluation is unavailable, the hook asks for high-risk calls
# where the host supports it, and defers low-risk calls to the host.
#
# Set DOLLHOUSE_HOOK_DEBUG=1 for debug logging to stderr.
# Set DOLLHOUSE_HOOK_PLATFORM to override the platform sent to the server.
# Set DOLLHOUSE_RUN_DIR to override the runtime-state directory (used by tests
# to isolate port-file writes from the shared ~/.dollhouse/run/ location).

# A profile credential belongs on curl stdin, never in xtrace, argv or an
# inherited/export-all environment. Host settings contain only the wrapper path.
set +x
set +a
HOOK_CURL_CONFIG=""
export -n HOOK_CURL_CONFIG INPUT TOOL_INPUT PAYLOAD RESPONSE NORMALIZED_RESPONSE EMITTED_RESPONSE
export -n INTEGRITY_CONTEXT MODEL_INTEGRITY
INTEGRITY_CONTEXT=""
MODEL_INTEGRITY=""

RUN_DIR="${DOLLHOUSE_RUN_DIR:-$HOME/.dollhouse/run}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck disable=SC1091 # Resolved at runtime via SCRIPT_DIR.
source "$SCRIPT_DIR/permission-hook-config.sh"
# shellcheck disable=SC2034 # Consumed by permission-port-discovery.sh after sourcing.
PORT_FILE="$RUN_DIR/permission-server.port"
AUTHORITY_FILE="$RUN_DIR/permission-authority.json"
HOOK_PLATFORM="${DOLLHOUSE_HOOK_PLATFORM:-claude_code}"
HOOK_RESPONSE_PLATFORM="$HOOK_PLATFORM"
if [[ "$HOOK_PLATFORM" == "cursor" && "${DOLLHOUSE_HOOK_RESPONSE_FORMAT:-}" == "claude" ]]; then
  HOOK_RESPONSE_PLATFORM="claude_code"
fi
readonly ANTIGRAVITY_PLATFORM="antigravity"
permission_hook_load_runtime_config
if [[ "$HOOK_PLATFORM" == "$ANTIGRAVITY_PLATFORM" ]]; then
  MAX_RETRIES=0
  (( INITIAL_TIMEOUT <= 5 )) || INITIAL_TIMEOUT=5
  REQUEST_BUDGET_SECONDS=5
fi
LEGACY_DIAGNOSTICS_LOG="$RUN_DIR/permission-hook-diagnostics.jsonl"
DIAGNOSTICS_LOG="${DOLLHOUSE_HOOK_DIAGNOSTICS_LOG:-$RUN_DIR/permission-hook-diagnostics/permission-hook-diagnostics.jsonl}"
OUTAGE_WARNING_MARKER="$RUN_DIR/permission-hook-outage-warning"

INPUT=""
TOOL_NAME=""
MCP_TOOL=""
HOOK_EVENT=""
AUTHORITY_HOST=""
AUTHORITY_MODE=""
PAYLOAD=""
RESPONSE=""
NORMALIZED_RESPONSE=""
EMITTED_RESPONSE=""
PORT=""
ENDPOINT=""
LAST_ATTEMPT="0"
LAST_CURL_EXIT=""
CURRENT_TIMEOUT="$INITIAL_TIMEOUT"

# Debug logging helper — writes to stderr so it doesn't pollute stdout
debug() {
  if [[ "${DOLLHOUSE_HOOK_DEBUG:-0}" == "1" ]]; then
    echo "[pretooluse] $*" >&2
  fi
  return 0
}

append_diagnostic_record() {
  local stage="$1"
  local outcome="$2"
  local diagnostic_tool=""
  local tool_pattern='^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$'

  if [[ "$DIAGNOSTICS_LOG" == "$LEGACY_DIAGNOSTICS_LOG" || "$DIAGNOSTICS_LOG" -ef "$LEGACY_DIAGNOSTICS_LOG" ]]; then
    return 0
  fi
  if [[ "$TOOL_NAME" =~ $tool_pattern ]]; then
    diagnostic_tool="$TOOL_NAME"
  fi
  node "$SCRIPT_DIR/permission-hook-diagnostics.mjs" "$DIAGNOSTICS_LOG" \
    "$HOOK_PLATFORM" "$stage" "$outcome" "$diagnostic_tool" \
    "$((SECONDS * 1000))" "$LAST_ATTEMPT" "$CURRENT_TIMEOUT" "$LAST_CURL_EXIT" "$stage" \
    >/dev/null 2>&1 || true
}

emit_response() {
  local response="$1"

  EMITTED_RESPONSE="$response"
  if [[ -n "$response" ]]; then
    printf '%s\n' "$response"
  fi

  return 0
}

is_read_only_mcp_name() {
  local tool="$1"
  local separated expanded word
  local -a words camel_words
  [[ "$tool" =~ ^[A-Za-z0-9][A-Za-z0-9_.:/-]*$ ]] || return 1
  separated="${tool//[_.:\/-]/ }"
  expanded=$(LC_ALL=C sed -E \
    -e 's/([a-z0-9])([A-Z])/\1 \2/g' \
    -e 's/([A-Z])([A-Z][a-z])/\1 \2/g' <<< "$separated") || return 1
  read -r -a words <<< "$separated"
  read -r -a camel_words <<< "$expanded"

  # Check both forms so mixed-case delimited words such as dElEtE still match.
  for word in "${words[@]}" "${camel_words[@]}"; do
    [[ " $OUTAGE_MCP_BLOCKING_WORDS " == *" $word "* ]] && return 1
  done
  [[ "${words[0]}" != "query" && "${camel_words[0]}" != "query" ]] || return 1
  if [[ "${words[0]}" == "fetch" || "${camel_words[0]}" == "fetch" ]]; then
    [[ "${words[*]}" == "fetch without side effects" ||
       "${camel_words[*]}" == "fetch without side effects" ]] || return 1
  fi
  [[ "${words[0]}" =~ $OUTAGE_MCP_READ_ONLY_PATTERN ||
     "${camel_words[0]}" =~ $OUTAGE_MCP_READ_ONLY_PATTERN ]]
}

is_outage_high_risk() (
  local name configured_tool mcp_name match_status
  local -a high_risk_tools
  # Scope case-insensitive matching to this check, including user-supplied EREs.
  shopt -s nocasematch
  # A payload with no usable tool name cannot be shown to be low-risk.
  [[ -n "${TOOL_NAME//[[:space:]]/}" ]] || return 0
  name="$TOOL_NAME"
  case "$HOOK_PLATFORM:$name" in
    cursor:shell|codex:exec_command|codex:shell_command|gemini:run_shell_command) name="bash" ;;
    cursor:delete|gemini:write_file) name="write" ;;
    gemini:replace) name="edit" ;;
    gemini:web_fetch) name="webfetch" ;;
    *) ;;
  esac
  read -r -a high_risk_tools <<< "$OUTAGE_HIGH_RISK_TOOLS"
  for configured_tool in "${high_risk_tools[@]}"; do
    [[ "$name" == "$configured_tool" ]] && return 0
  done

  case "$name" in
    mcp__?*__*)
      mcp_name="${name:5}"
      mcp_name="${mcp_name#*__}"
      ;;
    mcp:*) mcp_name="${name:4}" ;;
    # These spellings identify MCP, but do not reliably delimit the tool name.
    mcp_*|mcp/*) return 0 ;;
    *)
      [[ "$MCP_TOOL" == "true" ]] || return 1
      mcp_name="$name"
      ;;
  esac
  [[ -n "$mcp_name" ]] || return 0
  if [[ -n "$OUTAGE_MCP_HIGH_RISK_PATTERN" ]]; then
    [[ "$name" =~ $OUTAGE_MCP_HIGH_RISK_PATTERN ]]
    match_status=$?
    [[ "$match_status" == "1" ]] || return 0
  fi
  # A nonmatch or an invalid read-only expression both keep the call high-risk.
  ! is_read_only_mcp_name "$mcp_name"
)

handle_outage() {
  local stage="$1"
  local failure="$2"
  local advice="${3:-Restart the DollhouseMCP server and check the port file at $PORT_FILE.}"
  local reason="DollhouseMCP Gatekeeper unavailable: $failure."
  local decision="ask"
  debug "$reason"

  # Unknown hosts cannot safely defer to native permissions or owner handoff.
  if [[ "$HOOK_PLATFORM" == "custom" ]]; then
    append_diagnostic_record "$stage" "outage_deny"
    format_host_decision "deny" "$reason" || return 2
    return 0
  fi

  if [[ "$HOOK_HANDOFF_ACTIVE" == "true" ]]; then
    append_diagnostic_record "owner_handoff" "outage_deferred"
    [[ "$HOOK_PLATFORM" != "$ANTIGRAVITY_PLATFORM" ]] || emit_response '{"decision":"allow"}'
    return 0
  fi

  if ! is_outage_high_risk; then
    append_diagnostic_record "$stage" "outage_deferred"
    [[ "$HOOK_PLATFORM" != "$ANTIGRAVITY_PLATFORM" ]] || emit_response '{"decision":"allow"}'
    return 0
  fi

  if [[ "$stage" == "parse_tool_name_failed" ]]; then
    reason="$reason Check the client's hook configuration and see diagnostics at $DIAGNOSTICS_LOG."
  # An atomic mkdir elects one full warning until a valid evaluation returns.
  elif mkdir -p "$RUN_DIR" 2>/dev/null &&
       (umask 077; mkdir "$OUTAGE_WARNING_MARKER") 2>/dev/null; then
    reason="$reason $advice See diagnostics at $DIAGNOSTICS_LOG."
  fi

  # These installed hooks cannot request a native prompt.
  case "$HOOK_RESPONSE_PLATFORM" in
    codex|gemini|windsurf) decision="deny" ;;
    cursor)
      case "$HOOK_EVENT" in
        beforeShellExecution|beforeMCPExecution) ;;
        *) decision="deny" ;;
      esac
      ;;
    *) ;;
  esac

  if [[ "$HOOK_PLATFORM" == "windsurf" ]]; then
    append_diagnostic_record "$stage" "outage_$decision"
    printf '%s\n' "$reason" >&2
    return 2
  fi

  if ! EMITTED_RESPONSE=$(format_host_decision "$decision" "$reason" 2>/dev/null); then
    printf '%s\n' "$reason" >&2
    return 2
  fi
  append_diagnostic_record "$stage" "outage_$decision"
  emit_response "$EMITTED_RESPONSE"
}

handle_server_outage() {
  local code="$1"
  local failure advice
  case "$code" in
    rate_limited)
      failure="permission evaluation is rate-limited"
      advice="Wait before retrying the action."
      ;;
    invalid_request)
      failure="the permission server requires a valid tool name"
      advice="Check the client's permission hook configuration."
      ;;
    evaluation_failed)
      failure="permission evaluation could not complete"
      advice="Check the server logs and restart the DollhouseMCP server if evaluation keeps failing."
      ;;
    invalid_decision)
      failure="permission evaluation returned an invalid decision"
      advice="Check that the hook and the DollhouseMCP server are on compatible versions."
      ;;
    server_version_mismatch)
      handle_outage "$code" "the permission server returned a legacy decision ($code)" \
        "Restart older MCP client sessions so the permission server and hooks use compatible versions."
      return $?
      ;;
    session_initializing)
      handle_outage "$code" "the hook policy session is still initializing ($code)" \
        "Wait for MCP startup to finish and retry the action."
      return $?
      ;;
    session_unavailable)
      failure="the hook connection has no verified policy session"
      advice="Check the hook's session authentication setup. The outage policy applies until the hook can supply verified session credentials."
      ;;
    *)
      handle_outage "server_outage" "the permission server reported that evaluation is unavailable"
      return $?
      ;;
  esac
  handle_outage "server_outage" "$failure ($code)" "$advice"
}

authority_host_for_platform() {
  case "$HOOK_PLATFORM" in
    claude_code) echo "claude-code" ;;
    codex) echo "codex" ;;
    cursor) echo "cursor" ;;
    vscode) echo "vscode" ;;
    windsurf) echo "windsurf" ;;
    gemini) echo "gemini-cli" ;;
    antigravity) echo "$ANTIGRAVITY_PLATFORM" ;;
    *) echo "" ;;
  esac

  return 0
}

resolve_authority_mode() {
  local authority_host="$1"
  local cache_file="$RUN_DIR/permission-authority-${HOOK_PLATFORM}.cache"
  local resolved

  if [[ -z "$authority_host" || ! -f "$AUTHORITY_FILE" ]]; then
    echo "shared"
    return 0
  fi

  if [[ -f "$cache_file" ]]; then
    local cache_age
    cache_age=$(cache_file_age_seconds "$cache_file")
    if [[ -n "$cache_age" && "$cache_age" -lt "$AUTHORITY_CACHE_TTL_SECONDS" ]]; then
      resolved=$(tr -d '\r\n' < "$cache_file" 2>/dev/null)
      if [[ -n "$resolved" ]]; then
        debug "Authority cache hit for ${authority_host}: $resolved"
        echo "$resolved"
        return 0
      fi
    fi
  fi

  resolved=$(jq -r --arg host "$authority_host" '.hosts[$host].mode // .defaultMode // "shared"' "$AUTHORITY_FILE" 2>/dev/null)
  if [[ -z "$resolved" || "$resolved" == "null" ]]; then
    resolved="shared"
  fi

  printf '%s' "$resolved" > "$cache_file" 2>/dev/null || true
  echo "$resolved"
  return 0
}

cache_file_age_seconds() {
  local file_path="$1"
  local modified_epoch

  modified_epoch=$(stat -f %m "$file_path" 2>/dev/null || stat -c %Y "$file_path" 2>/dev/null)
  if [[ -z "$modified_epoch" ]]; then
    return 1
  fi

  echo $(( $(date +%s) - modified_epoch ))
  return 0
}

format_host_decision() {
  local decision="$1"
  local reason="$2"
  jq -cn --arg platform "$HOOK_RESPONSE_PLATFORM" --arg decision "$decision" --arg reason "$reason" --arg antigravity "$ANTIGRAVITY_PLATFORM" '
    if $platform == $antigravity then {decision: $decision, reason: $reason}
    elif $platform == "cursor" then {permission: $decision, user_message: $reason}
    elif $platform == "gemini" then {decision: $decision, reason: $reason}
    else {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: $decision,
        permissionDecisionReason: $reason
      }
    }
    end
  '
}

# Validate the response before treating no output as intentional. The Codex
# adapter uses an empty object for evaluated allows.
read_hook_response() {
  {
    IFS= read -r -d '' RESPONSE_STATUS &&
    IFS= read -r -d '' RESPONSE_CODE &&
    IFS= read -r -d '' RESPONSE_BLOCKED &&
    IFS= read -r -d '' RESPONSE_REASON &&
    IFS= read -r -d '' NORMALIZED_RESPONSE
  } < <(jq -Rjs --arg platform "$HOOK_PLATFORM" --arg response_platform "$HOOK_RESPONSE_PLATFORM" --arg http_status "$HTTP_STATUS" --arg installation_id "$HOOK_INSTALLATION_ID" \
    -f "$SCRIPT_DIR/permission-hook-response.jq" <<< "$RESPONSE" 2>/dev/null)
}

read_hook_input() {
  # A single JSON parse produces framed fields; no input is executed or evaluated.
  {
    IFS= read -r -d '' TOOL_NAME &&
    IFS= read -r -d '' HOOK_EVENT &&
    IFS= read -r -d '' MCP_TOOL &&
    IFS= read -r -d '' PAYLOAD &&
    { IFS= read -r -d '' INTEGRITY_CONTEXT || INTEGRITY_CONTEXT=""; }
  } < <(jq -jes --arg platform "$HOOK_PLATFORM" -f "$SCRIPT_DIR/permission-hook-input.jq" <<< "$INPUT" 2>/dev/null) || return 1
  [[ -n "${TOOL_NAME//[[:space:]]/}" && -n "$PAYLOAD" ]]
}

# shellcheck disable=SC1091 # Resolved at runtime via SCRIPT_DIR.
source "$SCRIPT_DIR/permission-port-discovery.sh"

INPUT=$(cat)
AUTHORITY_HOST=$(authority_host_for_platform)
AUTHORITY_MODE=$(resolve_authority_mode "$AUTHORITY_HOST")
debug "Authority mode for ${AUTHORITY_HOST:-unknown}: $AUTHORITY_MODE"

if [[ "$AUTHORITY_MODE" == "off" ]]; then
  append_diagnostic_record "authority_off" "no_decision"
  [[ "$HOOK_PLATFORM" != "$ANTIGRAVITY_PLATFORM" ]] || emit_response '{"decision":"allow"}'
  exit 0
fi

HOOK_HANDOFF_ACTIVE="false"
HOOK_HANDOFF_PRESENT="false"
HOOK_ENDPOINT=""
HOOK_CONNECT_COOLDOWN="false"
INPUT_VALID=true
read_hook_input 2>/dev/null || INPUT_VALID=false
# Only advance the checkpoint when the compact jq object can carry a report.
# Reserve room under the local body limit even for four-byte characters.
INTEGRITY_ACTION=""
if [[ "$INPUT_VALID" == true && "$HOOK_PLATFORM" == "claude_code" && -n "$INTEGRITY_CONTEXT" &&
      "$PAYLOAD" == \{*\} && ${#PAYLOAD} -lt 25000 ]]; then
  INTEGRITY_ACTION=integrity
fi
if ! { IFS= read -r -d '' HOOK_CURL_CONFIG && IFS= read -r -d '' HOOK_INSTALLATION_ID &&
       IFS= read -r -d '' HOOK_HANDOFF_ACTIVE && IFS= read -r -d '' HOOK_HANDOFF_PRESENT &&
       { IFS= read -r -d '' HOOK_ENDPOINT || true; } && { IFS= read -r -d '' HOOK_CONNECT_COOLDOWN || true; } &&
       { IFS= read -r -d '' MODEL_INTEGRITY || MODEL_INTEGRITY=""; }; } \
    < <(node "$SCRIPT_DIR/permission-hook-profile.mjs" curl-config "$INTEGRITY_ACTION" <<< "$INTEGRITY_CONTEXT" 2>/dev/null); then
  HOOK_CURL_CONFIG=""
  HOOK_HANDOFF_ACTIVE="false"
  HOOK_HANDOFF_PRESENT="false"
fi

if [[ "$INPUT_VALID" != true ]]; then
  handle_outage "parse_tool_name_failed" "could not parse the hook tool name or input"
  exit $?
fi

# Accept only the helper's compact JSON grammar. The server checks enum membership.
INTEGRITY_PATTERN='^\{"provider":"anthropic","reqs":(0|[1-9][0-9]{0,6}|10000000),"anomalies":\["[a-z_.]+"(,"[a-z_.]+")*\]\}$'
if [[ -n "$INTEGRITY_ACTION" && ${#MODEL_INTEGRITY} -le 512 && "$MODEL_INTEGRITY" =~ $INTEGRITY_PATTERN ]]; then
  PAYLOAD="${PAYLOAD%\}},\"model_integrity\":$MODEL_INTEGRITY}"
fi

if [[ -z "$HOOK_CURL_CONFIG" ]]; then
  handle_server_outage "session_unavailable"
  exit $?
fi

if [[ -n "$HOOK_ENDPOINT" ]]; then
  ENDPOINT="$HOOK_ENDPOINT"
  MAX_RETRIES=0
  if [[ "$HOOK_CONNECT_COOLDOWN" == "true" ]]; then
    handle_server_outage "session_unavailable"
    exit $?
  fi
else
  if ! PORT=$(resolve_permission_port); then
    handle_outage "port_discovery_failed" "the permission server may not be running (no usable permission server port file was found)"
    exit $?
  fi
  ENDPOINT="http://127.0.0.1:${PORT}/api/evaluate_permission"
fi
debug "Endpoint: $ENDPOINT"
debug "Evaluating: $TOOL_NAME"
debug "Platform: $HOOK_PLATFORM"

# Call the DollhouseMCP permission evaluation endpoint with exponential backoff.
# Retry on transient failures (connection refused, timeout) but not on HTTP errors.
ATTEMPT=0
TIMEOUT=$INITIAL_TIMEOUT
REQUEST_DEADLINE=$((SECONDS + REQUEST_BUDGET_SECONDS))

while [[ $ATTEMPT -le $MAX_RETRIES ]]; do
  REMAINING=$((REQUEST_DEADLINE - SECONDS))
  (( REMAINING > 0 )) || break
  LAST_ATTEMPT="$ATTEMPT"
  CURRENT_TIMEOUT=$((TIMEOUT < REMAINING ? TIMEOUT : REMAINING))
  CURL_OUTPUT=$(printf '%s\n' "$HOOK_CURL_CONFIG" | curl -q --config - --connect-timeout 2 --noproxy '*' -s --max-time "$CURRENT_TIMEOUT" --write-out '\n%{http_code}' -X POST "$ENDPOINT" \
    -H "Content-Type: application/json" \
    -d "$PAYLOAD" \
    2>/dev/null)
  CURL_EXIT=$?
  LAST_CURL_EXIT="$CURL_EXIT"
  if [[ -n "$HOOK_ENDPOINT" && ( "$CURL_EXIT" -eq 6 || "$CURL_EXIT" -eq 7 ) ]]; then
    node "$SCRIPT_DIR/permission-hook-profile.mjs" remote-connect-failed >/dev/null 2>&1 || true
  fi
  HTTP_STATUS="${CURL_OUTPUT##*$'\n'}"
  RESPONSE="${CURL_OUTPUT%$'\n'*}"

  if [[ $CURL_EXIT -eq 0 && -n "$RESPONSE" ]]; then
    if ! read_hook_response; then
      handle_outage "response_malformed" "the permission server returned a malformed decision"
      exit $?
    fi
    case "$RESPONSE_STATUS" in
      not_json)
        handle_outage "response_not_json" "the permission server returned non-JSON"
        exit $? ;;
      malformed)
        handle_outage "response_malformed" "the permission server returned a malformed decision"
        exit $? ;;
      outage)
        handle_server_outage "$RESPONSE_CODE"
        exit $? ;;
      success) ;;
      *)
        handle_outage "response_malformed" "the permission server returned an unrecognized decision status"
        exit $? ;;
    esac

    if [[ "$HTTP_STATUS" != 2[0-9][0-9] ]]; then
      handle_outage "response_http_error" "the permission server returned an HTTP error"
      exit $?
    fi

    if [[ -n "$HOOK_ENDPOINT" ]]; then
      node "$SCRIPT_DIR/permission-hook-profile.mjs" remote-recovered >/dev/null 2>&1 || true
    fi
    rmdir "$OUTAGE_WARNING_MARKER" 2>/dev/null || true
    if [[ "$HOOK_HANDOFF_PRESENT" == "true" ]]; then
      node "$SCRIPT_DIR/permission-hook-profile.mjs" clear-handoff >/dev/null 2>&1 || true
    fi
    if [[ "$RESPONSE_BLOCKED" == "true" ]]; then
      append_diagnostic_record "response_normalized" "deny"
      [[ -z "$RESPONSE_REASON" ]] || printf '%s\n' "$RESPONSE_REASON" >&2
      exit 2
    fi

    EMITTED_RESPONSE="$NORMALIZED_RESPONSE"
    if [[ -n "$NORMALIZED_RESPONSE" ]]; then
      append_diagnostic_record "response_normalized" "success"
    else
      append_diagnostic_record "response_allowed_without_output" "success"
    fi
    emit_response "$NORMALIZED_RESPONSE"
    exit 0
  fi

  ATTEMPT=$((ATTEMPT + 1))
  if [[ $ATTEMPT -le $MAX_RETRIES ]]; then
    BACKOFF=$((1 << (ATTEMPT - 1)))
    (( BACKOFF < REQUEST_DEADLINE - SECONDS )) || break
    RETRY_MESSAGE="Attempt $ATTEMPT failed (curl exit $CURL_EXIT) — retrying in ${BACKOFF}s"
    debug "$RETRY_MESSAGE"
    append_diagnostic_record "curl_retry" "retrying"
    sleep "$BACKOFF"
    TIMEOUT=$((TIMEOUT * 2))
  fi
done

case "$LAST_CURL_EXIT" in
  7) transport_failure="the permission server is not running or is refusing connections" ;;
  28) transport_failure="the permission server is not responding (timed out)" ;;
  0) transport_failure="the permission server returned an empty response" ;;
  *) transport_failure="the permission server could not be reached" ;;
esac
handle_outage "curl_attempts_exhausted" "$transport_failure. No policy decision arrived within the hook's request budget"
exit $?
