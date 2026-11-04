#!/usr/bin/env bash
# Run an ISOLATED dev instance of Scriptorium.
#
# Never touches the live launchd server on :3777 or its terminal registry:
# this runs node directly, on its own PORT, with its own state dir (.dev-state,
# git-ignored). Use it to build/test the terminal backend safely.
#
# Usage:
#   scripts/dev.sh                 # foreground on :3778, state in .dev-state
#   PORT=3801 scripts/dev.sh       # pick a port (worktrees get unique ports)
#
# Every knob below reads in either spelling: SCRIPTORIUM_<X> (canonical) or
# REPORT_VIEWER_<X> (its deprecated alias, phase 1 increment 1.1).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# --- One spelling per key ---------------------------------------------------
# config.js's loader reads SCRIPTORIUM_<X> and REPORT_VIEWER_<X> as one key
# and refuses to boot when the two disagree on an isolation key. dev.sh resolves
# each key it passes the same way first (the canonical spelling wins), refuses
# the same conflicts before it creates or starts anything, and hands node exactly
# one spelling of each, so the loader never sees a pair from here. Messages name
# keys only, never a value. Isolation keys dev.sh does not pass (LEAK_SWEEP,
# BIN_DIR_OVERRIDE, ENV_FILES) reach node as they are, and the loader judges them.

# Succeeds when both spellings of <X> are set (even to "") and differ: phase 1's
# fold test, at least as strict as the loader's (which compares trimmed values).
spellings_differ() {
  local canonical="SCRIPTORIUM_$1" legacy="REPORT_VIEWER_$1"
  [ -n "${!canonical+x}" ] && [ -n "${!legacy+x}" ] && [ "${!canonical}" != "${!legacy}" ]
}
# "SCRIPTORIUM_<X> vs REPORT_VIEWER_<X>, ..." for each named key whose spellings differ.
differing_pairs() {
  local key out=""
  for key in "$@"; do
    if spellings_differ "$key"; then out="$out${out:+, }SCRIPTORIUM_$key vs REPORT_VIEWER_$key"; fi
  done
  printf '%s' "$out"
}

# DEV_SLACK_SOCKET is dev.sh's own spelling of the DEV_ALLOW_UPSTREAM opt-in (=1
# sets it, below), so a conflict there fails closed like DEV_ALLOW_UPSTREAM's.
fatal_pairs="$(differing_pairs STATE_DIR WORKTREES_ROOT DEV_ALLOW_UPSTREAM WHATSAPP DEV_SLACK_SOCKET)"
if [ -n "$fatal_pairs" ]; then
  echo "dev.sh: conflicting env spellings for isolation keys (unset one, or make them equal): $fatal_pairs" >&2
  exit 1
fi
overridden_pairs="$(differing_pairs WHATSAPP_DB WHATSAPP_PREFS WORKSPACES_DIR)"
if [ -n "$overridden_pairs" ]; then
  echo "dev.sh: the canonical spelling wins over a different legacy value: $overridden_pairs" >&2
fi

PORT="${PORT:-3778}"
STATE_DIR="${SCRIPTORIUM_STATE_DIR:-${REPORT_VIEWER_STATE_DIR:-$ROOT_DIR/.dev-state}}"
# Scope request worktrees away from the live server's: the git repo is shared,
# so a dev boot using the live default root would sweep (delete) the live
# server's in-flight req-* worktrees on startup.
WORKTREES_ROOT="${SCRIPTORIUM_WORKTREES_ROOT:-${REPORT_VIEWER_WORKTREES_ROOT:-$STATE_DIR/worktrees}}"
# Dev workspace dirs and home folders stay in the dev state, never the real
# home: the state dir is inside the checkout, so the server's own default would
# be ~/scriptorium-workspaces (config.js defaultWorkspacesRoot, phase 0 0.12).
# A set canonical spelling wins even when empty (as the warning above says);
# empty from either spelling means the dev default.
if [ -n "${SCRIPTORIUM_WORKSPACES_DIR+x}" ]; then
  WORKSPACES_DIR="$SCRIPTORIUM_WORKSPACES_DIR"
else
  WORKSPACES_DIR="${REPORT_VIEWER_WORKSPACES_DIR-}"
fi
WORKSPACES_DIR="${WORKSPACES_DIR:-$STATE_DIR/workspaces}"
mkdir -p "$STATE_DIR"

echo "Scriptorium DEV (isolated)"
echo "  url    : http://localhost:$PORT"
# The API token (api-token.js) is enforced unless this shell sets another mode:
# a browser needs a launch link, minted on demand (never printed here).
if [ "${SCRIPTORIUM_API_AUTH:-${REPORT_VIEWER_API_AUTH:-enforce}}" = enforce ]; then
  echo "  auth   : authorize a browser with: npm run open -- --state-dir $STATE_DIR"
fi
echo "  state  : $STATE_DIR"
echo "  wtrees : $WORKTREES_ROOT"
echo "  wspaces: $WORKSPACES_DIR"
echo "  cwd    : $ROOT_DIR"
echo "  (live launchd server on :3777 is untouched)"

# A dev instance reaches only loopback fakes (phase 2 increment 2.11: config.js's
# upstream guard suppresses a credential whose upstream is real, so a token this
# shell exports reaches nothing), and it starts with no credentials: only the
# primary reads credential lines from .env.local (2.6a). Real Slack COMPETES
# with :3777: Slack load-balances events across every Socket Mode connection for
# an app, and the events relay keeps ONE consumer (a dev connection would
# replace :3777's, and its ACKs delete the buffered events).
# Opt in with SCRIPTORIUM_DEV_SLACK_SOCKET=1 (or REPORT_VIEWER_DEV_SLACK_SOCKET=1)
# only for deliberate integration testing, accepting that it competes with the
# live service: it sets SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1, so every integration
# may reach its real upstream with the credentials this shell exports (export
# SLACK_API_TOKEN / SLACK_APP_TOKEN or the relay pair first) or a Connect here.
# DEV_ALLOW_UPSTREAM is always pinned from the shell (empty unless set there or
# opted in below); the server never reads it from an env file either.
DEV_ALLOW_UPSTREAM="${SCRIPTORIUM_DEV_ALLOW_UPSTREAM-${REPORT_VIEWER_DEV_ALLOW_UPSTREAM-}}"
if [ "${SCRIPTORIUM_DEV_SLACK_SOCKET-${REPORT_VIEWER_DEV_SLACK_SOCKET-0}}" = "1" ]; then
  DEV_ALLOW_UPSTREAM=1
fi
if [ "$DEV_ALLOW_UPSTREAM" = "1" ]; then
  echo "  upstrm : real upstreams ENABLED — Slack Socket Mode / the events relay COMPETE with live :3777, will steal its events"
  echo "           credentials from this shell's env or a Connect here only; never .env.local"
else
  echo "  upstrm : loopback only (SCRIPTORIUM_DEV_SLACK_SOCKET=1 + the tokens exported in this shell to reach real Slack)"
fi

# The WhatsApp chip is live-only by default (plugins/whatsapp). Pin the flag from the
# shell so a WHATSAPP line (either spelling) that leaked into the shared
# .env.local can never point a dev boot at the real store. To opt in, build a
# fixture with scripts/fixtures/whatsapp-fixture.mjs and pass BOTH of its paths,
# in either spelling:
#   SCRIPTORIUM_WHATSAPP=1 SCRIPTORIUM_WHATSAPP_DB=<fixture.sqlite> \
#     SCRIPTORIUM_WHATSAPP_PREFS=<fixture.plist> scripts/dev.sh
#   REPORT_VIEWER_WHATSAPP=1 REPORT_VIEWER_WHATSAPP_DB=<fixture.sqlite> \
#     REPORT_VIEWER_WHATSAPP_PREFS=<fixture.plist> scripts/dev.sh
# (The manifest's liveData leaves the plugin off for an isolated =1 missing either path.)
WHATSAPP="${SCRIPTORIUM_WHATSAPP-${REPORT_VIEWER_WHATSAPP-}}"

# The exec env, built explicitly: drop both spellings of every key dev.sh passes
# (and of its own DEV_SLACK_SOCKET, which the server never reads), then set the
# canonical one. The fixture paths pass only when set, as before.
unset_args=()
for key in STATE_DIR WORKTREES_ROOT WORKSPACES_DIR DEV_ALLOW_UPSTREAM WHATSAPP WHATSAPP_DB WHATSAPP_PREFS MODE DEV_SLACK_SOCKET; do
  unset_args+=(-u "REPORT_VIEWER_$key" -u "SCRIPTORIUM_$key")
done
pinned=(
  PORT="$PORT"
  SCRIPTORIUM_STATE_DIR="$STATE_DIR"
  SCRIPTORIUM_WORKTREES_ROOT="$WORKTREES_ROOT"
  SCRIPTORIUM_WORKSPACES_DIR="$WORKSPACES_DIR"
  SCRIPTORIUM_DEV_ALLOW_UPSTREAM="$DEV_ALLOW_UPSTREAM"
  SCRIPTORIUM_WHATSAPP="$WHATSAPP"
  SCRIPTORIUM_MODE=dev
)
for key in WHATSAPP_DB WHATSAPP_PREFS; do
  canonical="SCRIPTORIUM_$key" legacy="REPORT_VIEWER_$key"
  if [ -n "${!canonical+x}" ]; then
    pinned+=("$canonical=${!canonical}")
  elif [ -n "${!legacy+x}" ]; then
    pinned+=("$canonical=${!legacy}")
  fi
done

# --rv-dev-state-dir puts the state dir in the server's argv (server.js ignores
# extra argv; only argv[2] === "--import-check" means anything). pkill reads argv
# only, so without it `pkill -f <checkout>/.dev-state` killed the dev server's
# ptyhost daemons but left the server itself listening (the same gap probe-lib's
# --rv-probe-dir closed for probe servers).
exec env "${unset_args[@]}" "${pinned[@]}" node server.js --rv-dev-state-dir="$STATE_DIR"
