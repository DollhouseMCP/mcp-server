# Decode and validate the response in one process; never echo a raw outage reason.
# Framing is internal and contains no unescaped NULs from the response.
def response_platform: $ARGS.named.response_platform // $platform;
def normalized:
def valid_decision: IN("allow", "deny", "ask") or ($platform == "antigravity" and . == "force_ask");
def optional_reason: . == null or type == "string";
if type != "object" then
  empty
elif .status == "outage" then
  {status: "outage", code: (.code | strings // "")}
elif $platform == "codex" and length == 0 then
  {status: "success"}
elif $platform == "custom" then
  select(($ARGS.named.http_status // "200") == "200")
  | select(has("status") | not)
  | .hookSpecificOutput | objects
  | select(.hookEventName == "PreToolUse" and (.permissionDecision | valid_decision))
  | select((has("permissionDecisionReason") | not) or (.permissionDecisionReason | type == "string"))
  | {status: "success", output: {hookSpecificOutput: {
      hookEventName, permissionDecision, permissionDecisionReason: (.permissionDecisionReason // "")
    }}}
else
  (if has("hookSpecificOutput") then
     .hookSpecificOutput
     | objects
     | select(.hookEventName == null or .hookEventName == "PreToolUse")
     | .permissionDecision
   elif $platform == "cursor" then .permission // .decision
   elif $platform == "windsurf" or $platform == "vscode" then
     .decision // (if (.allowed | type) == "boolean" then (if .allowed then "allow" else "deny" end) else null end)
   else .decision
   end) as $decision
  | (.hookSpecificOutput.permissionDecisionReason // .hookSpecificOutput.reason // .reason // .message
     // (if $platform == "cursor" and response_platform == "claude_code" then .user_message else null end)) as $reason
  | select(($decision | valid_decision) and ($reason | optional_reason))
  | if $platform == "windsurf" then
      {status: "success", blocked: ($decision != "allow"), reason: $reason}
    elif $platform == "codex" and $decision == "allow" then
      {status: "success"}
    elif $platform == "codex" and $decision == "ask" then
      empty
    elif response_platform == "cursor" and has("permission") then
      {status: "success", output: .}
    elif response_platform == "cursor" then
      {status: "success", output: ({permission: $decision} + (if $reason then {reason: $reason} else {} end))}
    elif $platform == "antigravity" then
      {status: "success", output: ({decision: $decision} + (if $reason then {reason: $reason} else {} end))}
    elif $platform == "gemini" then
      select(has("decision") and $decision != "ask") | {status: "success", output: .}
    elif $platform == "claude_code" and .hookSpecificOutput.hookEventName == "PreToolUse" then
      {status: "success", output: .}
    else
      {status: "success", output: {
        hookSpecificOutput: ({
          hookEventName: "PreToolUse",
          permissionDecision: $decision
        }
        + (if response_platform == "claude_code" or $platform == "codex" or $reason
           then {permissionDecisionReason: ($reason // "")}
           else {} end))
      }}
    end
end;
(try {response: fromjson} catch {parseError: true})
| (if .parseError then {status: "not_json"}
   else .response
     | (if type == "object" and .status == "outage" then .
        # A valid legacy decision (including Codex's empty allow) is diagnostic
        # evidence only. Never emit it or accept a malformed/mismatched marker.
        elif type == "object" and (has("_dollhouseHook") | not)
             and ($ARGS.named.http_status // "200") == "200"
             and (try any(normalized; .status == "success") catch false)
        then {status: "outage", code: "server_version_mismatch"}
        elif type == "object" and (._dollhouseHook | type) == "object" and ._dollhouseHook.version == 1 and ._dollhouseHook.installationId == $installation_id then del(._dollhouseHook)
        else {status: "outage", code: "session_unavailable"} end)
     | ([normalized] | if length == 1 then .[0] else {status: "malformed"} end) end)
| [.status,
   (.code | if type == "string" and test("^[a-z_]{1,64}$") then . else "" end),
   ((.blocked // false) | tostring),
   ((.reason // "") | gsub("\u0000"; "")),
   (if .output == null then "" else .output | tojson end)]
| .[] | ., "\u0000"
