#!/bin/bash
# Standard PreToolUse JSON for explicitly configured tools.
export DOLLHOUSE_HOOK_PLATFORM="custom"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || exit 2
exec bash "$SCRIPT_DIR/pretooluse-dollhouse.sh"
