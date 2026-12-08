# DollhouseMCP Hooks

Run `npx -y @dollhousemcp/hooks setup` and approve the setup request in your signed-in browser. The CLI detects your coding tools and writes their hook registrations and private profiles. Setup requires Node.js 18+, Bash, jq and curl.

Use `--platform claude-code,codex` to select tools, `--endpoint https://beta.dollhousemcp.com` for Beta, or `--no-open` to display the browser URL in a remote terminal. The `--high-risk-only` preset supports Claude Code and VS Code.

Run `npx -y @dollhousemcp/hooks status` to inspect wrapper registrations and profiles. For manual installation, open **Connect → Local Hooks → Advanced / Manual Setup** in the Console and run the generated command. Enter the one-time token at the hidden prompt.
