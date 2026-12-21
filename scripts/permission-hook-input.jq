# One parse/normalization pass. NUL-framed fields are read without eval by Bash.
# Policy session selection is deliberately absent from this client payload.
def text: type == "string" and length > 0 and (test("[\u0000-\u001f\u007f]") | not);
def key_count($keys): . as $obj | [$keys[] | select(. as $key | $obj | has($key))] | length;
# Only one spelling may supply the policy target. Never synthesize an empty
# target for a malformed web call, even when the policy permits Tool:*.
def web_call($tool; $keys):
  select(key_count($keys) == 1)
  | .[$keys[]] | select(text and test("\\S"))
  | {name: $tool, input: {($keys[0]): .}, mcp: false};
def optional($root; $target; $keys):
  [$keys[] as $key | $root[$key] | select(type == "string" and length > 0)]
  | if length > 0 then {($target): first} else {} end;
def vscode_name:
  if IN("runTerminalCommand", "run_terminal_command", "run_in_terminal", "terminal_command") then "Bash"
  elif IN("createFile", "create_file", "writeFile", "write_file") then "Write"
  elif IN("editFile", "edit_file", "editFiles", "replace_string_in_file", "multi_edit") then "Edit"
  elif IN("readFile", "read_file", "openFile", "open_file") then "Read"
  elif IN("findFiles", "find_files", "glob_search") then "Glob"
  elif IN("searchWorkspace", "search_workspace", "searchInFiles", "grep_search") then "Grep"
  elif IN("fetchWebPage", "fetch_web_page", "fetch_webpage") then "WebFetch"
  elif IN("searchWeb", "search_web") then "WebSearch"
  else . end;
def minimize($name):
  if $name == "Write" or $name == "Edit" or $name == "NotebookEdit" or $name == "MultiEdit" then
    del(.content, .old_string, .new_string, .new_source,
        .Content, .Replacement, .OldString, .NewString, .NewSource)
    | if (.edits | type) == "array" then
        .edits |= map(if type == "object" then del(.old_string, .new_string, .content, .new_source) else . end)
      else . end
  else . end;

def visible: type == "string" and test("\\S") and (test("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]") | not);
def standard_call:
  key_count(["tool_name","toolName","tool","name"]) == 1 and
  key_count(["tool_input","toolInput","toolArgs","input"]) == 1 and
  ([.tool_input, .toolInput, .toolArgs, .input] | any(type == "object")) and
  ([.tool_name, .toolName, .tool, .name] | any(visible and length <= 200)) and
  (all(.hook_event_name, .hookEventName, .agent_action_name, .event_name, .eventName, .event;
    . == null or . == "PreToolUse")) and
  (all(.cwd, .model, .turn_id, .turnId, .tool_use_id, .toolUseId, .transcript_path, .transcriptPath;
    . == null or visible));

select(length == 1) | .[0] | objects | . as $root
| select($platform != "custom" or standard_call)
| (.hook_event_name // .hookEventName // .agent_action_name // .event_name // .eventName // .event // "") as $event
| select(($event | type) == "string" and ($event | test("[\u0000-\u001f\u007f]") | not))
| (has("mcp_server_name") or has("mcpServerName") or has("server_name") or $event == "beforeMCPExecution") as $mcp
| (if $platform == "antigravity" then
     select($event == "PreToolUse")
     | .toolCall | objects | .name as $name | (.args // {}) as $args
     | select($args | type == "object")
     | (if $name == "run_command" then
          select($args.CommandLine | type == "string") | {name: "Bash", input: {command: $args.CommandLine}, mcp: false}
        elif $name == "search_web" then
          $args | web_call("WebSearch"; ["query", "Query"])
        elif $name == "read_url_content" then
          $args | web_call("WebFetch"; ["url", "Url", "URL"])
        elif (["edit_file", "write_file", "read_file"] | index($name)) != null then
          select($args.Path | type == "string")
          | {name: ({edit_file: "Edit", write_file: "Write", read_file: "Read"}[$name]), input: ($args + {file_path: $args.Path}), mcp: false}
        elif $name == "call_mcp_tool" then
          # Do not discard a second identity or argument envelope before recovery validation.
          select($args | key_count(["toolName","tool_name","name","ToolName"]) == 1
            and key_count(["serverName","server_name","ServerName"]) <= 1
            and key_count(["arguments","args","Arguments"]) <= 1)
          | ($args.toolName // $args.tool_name // $args.name // $args.ToolName) as $tool
          | ($args.serverName // $args.server_name // $args.ServerName) as $server
          | select($tool | text)
          | select($server == null or (($server | text) and
              (($tool | startswith("mcp__") | not) or ($tool | startswith("mcp__" + $server + "__")))))
          | {name: (if $tool | startswith("mcp__") then $tool
                    elif ($server | type) == "string" and ($server | length) > 0 then "mcp__" + $server + "__" + $tool else $tool end),
             input: ($args.arguments // $args.args // $args.Arguments // {}), mcp: true}
        else {name: $name, input: $args, mcp: false} end)
   elif $platform == "cursor" and $event == "beforeShellExecution" then
     {name: "Bash", input: ({command} + (if .cwd then {cwd} else {} end)), mcp: false}
   elif $platform == "windsurf" and $event == "pre_run_command" then
     {name: "Bash", input: ({command: (.tool_info.command_line // .toolInfo.commandLine // .command_line // .commandLine // .command // .input.command // .tool_input.command // "")}
       + ((.cwd // .working_directory // .workingDirectory // .tool_info.cwd // .toolInfo.cwd) as $cwd
          | if $cwd == null then {} else {cwd: $cwd} end)), mcp: false}
   elif $platform == "windsurf" and $event == "pre_mcp_tool_use" then
     {name: (.tool_info.mcp_tool_name // .tool_name // .toolName // (.tool | objects | .name)
         // .tool_info.name // .toolInfo.name // .name // .mcp_tool_name),
      input: ((.tool_info.mcp_tool_arguments // .tool_arguments // .toolArgs // .input.arguments // .arguments // .tool_input // .input // {})
        + ((.tool_info.mcp_server_name // .server_name // .serverName // .mcp_server_name) as $server
           | if $server == null then {} else {server_name: $server} end)), mcp: true}
   else
     (.tool_name // .toolName // .tool // .name) as $name
     | ([.tool_input, .toolInput, .toolArgs, .input] | map(select(. != null)) | if length == 0 then {} else first end) as $args
     | {name: (if $platform == "vscode" then $name | vscode_name else $name end),
        input: (if $platform == "cursor" and $mcp and ($args | type) == "string" then $args | fromjson
          elif $platform == "vscode" and ($name | IN("runTerminalCommand", "run_terminal_command", "run_in_terminal", "terminal_command")) then
            {command: ($args.command // $args.commandLine // "")}
            + ((.cwd // .working_directory // .workingDirectory) as $cwd | if $cwd == null then {} else {cwd: $cwd} end)
          else $args end), mcp: $mcp}
   end)
| select(.name | text)
| .name as $name | if (.input | type) == "object" then .input |= minimize($name) else .input = null end
| . as $call
| ({tool_name: .name, input: .input, platform: $platform}
   + optional($root; "turn_id"; ["turn_id", "turnId"])
   + optional($root; "tool_use_id"; ["tool_use_id", "toolUseId"])
   + optional($root; "transcript_path"; ["transcript_path", "transcriptPath"])
   + optional($root; "cwd"; ["cwd"])
   + optional($root; "model"; ["model"])) as $payload
| (if $platform == "antigravity" then $payload
     + optional($root; "model"; ["modelName"])
     + optional($root.toolCall; "tool_use_id"; ["id"])
   else $payload end) as $payload
# Local-only frame. Never include a session selector in the evaluation body.
| (if $platform == "claude_code" and ($root.session_id | type == "string" and length <= 256)
      and ($payload.transcript_path | type == "string" and length <= 4096)
   then {session_id: $root.session_id, transcript_path: $payload.transcript_path} | tojson
   else "" end) as $context
| [$call.name, $event, ($call.mcp | tostring), (if $call.input == null then "" else $payload | tojson end), $context]
| .[] | ., "\u0000"
