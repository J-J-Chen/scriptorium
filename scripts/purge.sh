#!/usr/bin/env bash
# Removes everything this install wrote, then says what it left behind (phase 5
# increment 5.16): this checkout's proven LaunchAgent, the processes naming its
# state dir, its Cursor hooks, the state dir and the socket alias dir.
#
#   scripts/purge.sh [--dry-run] [--state-dir DIR] [--include-legacy] [--yes]
#
# --dry-run prints the plan and changes nothing. Without --yes it asks for the
# state dir's full path to be typed at the terminal. scripts/purge.mjs holds the
# steps and the guards (its header is the contract); this wrapper only finds
# node. docs/operations.md "Uninstall" is the owner's guide.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "purge: node is not on PATH" >&2
  exit 1
fi
exec node "$ROOT_DIR/scripts/purge.mjs" "$@"
