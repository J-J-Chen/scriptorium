#!/usr/bin/env bash
# Deploy and manage the Slack Events relay Worker (cloudflare/slack-relay/) on
# WHICHEVER Cloudflare account you are logged into. Nothing account-specific is
# stored in the repo: the account comes from your `wrangler login` (or
# CLOUDFLARE_API_TOKEN, plus CLOUDFLARE_ACCOUNT_ID when the token sees several
# accounts), and the Worker's host comes from the deploy itself. The only
# things written locally are the relay pair, SLACK_RELAY_URL and
# SLACK_RELAY_TOKEN, by `activate` after you confirm: into the secret store
# (STATE_DIR/secrets.json through scripts/secrets.mjs, the state dir the
# service's, from scripts/service-env.mjs --env), and into the SLACK_RELAY_*
# lines .env.local already has, which the server reads first (never a line
# added). Runbook: cloudflare/slack-relay/README.md.
#
# Usage:
#   scripts/slack-relay.sh setup [--name <worker>] [--url <https://host>]
#   scripts/slack-relay.sh signing-secret [--name <worker>] [--url <https://host>]
#   scripts/slack-relay.sh activate [--name <worker>] [--url <https://host>]
#   scripts/slack-relay.sh rotate-token [--name <worker>] [--url <https://host>]
#   scripts/slack-relay.sh status
#   scripts/slack-relay.sh teardown [--name <worker>] [--url <https://host>]
#   ... any command with --dry-run: print every step, change nothing, write nothing.
#
# setup deploys and sets the Slack Signing Secret, nothing else, and prints the
# Request URL only after a self-test: a url_verification signed with the pasted
# secret, as Slack signs it, must come back with its challenge. signing-secret
# sets (and self-tests) just the secret, without a deploy. activate (also
# `rotate-token`) sets a fresh RELAY_TOKEN and stores the pair: run it only
# once Slack delivers to the relay, or a server restart in between would leave
# Socket Mode while Slack still uses it, with nobody reading events. status
# reads the pair the server would (the .env.local line, else the store);
# teardown offers to remove it from both, once the store's `unset --check`
# passed before the Worker's delete.
#
# Secrets never reach argv, a log or the terminal: `wrangler secret put` and the
# self-test's HMAC (node) read them from stdin, curl reads its headers from
# stdin, scripts/secrets.mjs takes a value on stdin and hands a stored one back
# on fd 3, every secret prompt is hidden, the generated token is never printed,
# and the script refuses to run under xtrace. --dry-run still reads the store.
# SLACK_RELAY_ENV_FILE (probe-only) points the .env.local reads/writes elsewhere
# and is then the store CLI's only env file.
# The self-test's clock is `date +%s` and `sleep`, which the probes shim.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RELAY_DIR="$ROOT_DIR/cloudflare/slack-relay"
ENV_FILE="${SLACK_RELAY_ENV_FILE:-$ROOT_DIR/.env.local}"
DEFAULT_NAME="slack-events-relay"
# setup's one-line cost note; the math is in the README's Runbook ("Plan").
PLAN_NOTE="Plan: ~4 rows written per relayed event; Workers Free's 100,000 rows/day (~24,000 events) can run out on a busy day, and then Slack disables events. Use Workers Paid (\$5/month; README, Runbook)."
ENV_KEYS_RE='^[[:space:]]*SLACK_RELAY_(URL|TOKEN)='
HTTPS_ORIGIN_RE='^https://[A-Za-z0-9.-]+(:[0-9]+)?$'
# A local `wrangler dev` (the probes): signing-secret only, and only self-tested.
LOOPBACK_ORIGIN_RE='^http://(127[.]0[.]0[.]1|localhost|\[::1])(:[0-9]+)?$'
# The self-test retries what a new Worker or secret answers while it propagates:
# a brand-new workers.dev Worker answered 404 for ~3 min after its deploy
# (2026-10-23), so not-live answers get 5 min from the first try and a 401 60 s
# from the first 401: deadlines, not try counts, since a try that times out
# takes up to 10 s. Tries 5 s apart, a progress line every ~15 s.
SELFTEST_PAUSE_S=5
SELFTEST_LIVE_S=300
SELFTEST_AUTH_S=60
SELFTEST_PROGRESS_S=15

usage() {
  sed -n '/^# Usage:/,/^#   \.\.\. any command/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
  echo "slack-relay.sh: $*" >&2
  exit 1
}

usage_error() {
  echo "slack-relay.sh: $*" >&2
  usage >&2
  exit 2
}

# xtrace (bash -x, set -x) would print the secrets and the token this script
# handles, the Signing Secret several times per self-test try.
case $- in *x*) die "run it without -x: xtrace would print the secrets it handles (--dry-run shows every step)" ;; esac

# ---- arguments ------------------------------------------------------------

COMMAND=""
NAME="$DEFAULT_NAME"
URL_OVERRIDE=""
DRY_RUN=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --name)
      [ "$#" -ge 2 ] || usage_error "--name needs a value"
      NAME="$2"
      shift
      ;;
    --url)
      [ "$#" -ge 2 ] || usage_error "--url needs a value"
      URL_OVERRIDE="$2"
      shift
      ;;
    -h|--help|help) usage; exit 0 ;;
    -*) usage_error "unknown option '$1'" ;;
    *)
      [ -z "$COMMAND" ] || usage_error "unexpected argument '$1'"
      COMMAND="$1"
      ;;
  esac
  shift
done

case "$COMMAND" in
  setup|signing-secret|activate|rotate-token|status|teardown) ;;
  "") usage_error "missing command" ;;
  *) usage_error "unknown command '$COMMAND'" ;;
esac
# Cloudflare's Worker name rules: lowercase letters, digits and dashes.
[[ "$NAME" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || usage_error "invalid worker name '$NAME'"
if [ -n "$URL_OVERRIDE" ]; then
  URL_OVERRIDE="${URL_OVERRIDE%/}"
  if ! [[ "$URL_OVERRIDE" =~ $HTTPS_ORIGIN_RE ]] \
    && ! { [ "$COMMAND" = signing-secret ] && [[ "$URL_OVERRIDE" =~ $LOOPBACK_ORIGIN_RE ]]; }; then
    usage_error "--url must be https://<host>, e.g. https://relay.example.workers.dev"
  fi
fi

# ---- helpers --------------------------------------------------------------

say() { printf '%s\n' "$*"; }
dry() { printf '[dry-run] %s\n' "$*"; }

# yes/no from the terminal; anything but y/yes (EOF included) is no. The prompt
# goes to stderr even when stdin is not a terminal (read -p would drop it).
# $2=hidden (a question right after a secret prompt): the answer is read hidden
# and shown only when it is a plain y/n, so a second paste stays off screen.
confirm() {
  local answer=""
  printf '%s [y/N] ' "$1" >&2
  if [ "${2:-}" = hidden ]; then
    read -r -s answer || true
    if [[ "$answer" =~ ^([Yy]([Ee][Ss])?|[Nn]([Oo])?)?$ ]]; then echo "$answer" >&2; else echo "(not shown: not a y/n answer)" >&2; fi
  else
    read -r answer || true
  fi
  [[ "$answer" =~ ^[Yy]([Ee][Ss])?$ ]]
}

# host[:port] of a URL, lowercased ("" without a scheme); query and path dropped.
url_host() {
  local rest="${1#*://}"
  [ "$rest" != "$1" ] || return 0
  printf '%s' "${rest%%[/?#]*}" | tr '[:upper:]' '[:lower:]'
}

# A workers.dev host is <name>.<subdomain>.workers.dev, the subdomain being the
# account's. Any other host (a custom domain) cannot be checked and fits any name.
host_fits_name() {
  local re="^${NAME}[.][a-z0-9-]+[.]workers[.]dev\$"
  case "$1" in
    *.workers.dev) [[ "$1" =~ $re ]] ;;
    *) return 0 ;;
  esac
}

# --name, for a command line to copy (omitted for the default name).
name_arg() {
  if [ "$NAME" != "$DEFAULT_NAME" ]; then printf ' --name %s' "$NAME"; fi
}

# wrangler from the Worker's own pinned devDependency (never a global one).
wrangler_cmd() {
  if [ "$DRY_RUN" = 1 ]; then
    dry "wrangler $* (in cloudflare/slack-relay)"
    return 0
  fi
  (cd "$RELAY_DIR" && npx --no-install wrangler "$@")
}

ensure_wrangler() {
  if [ -x "$RELAY_DIR/node_modules/.bin/wrangler" ]; then return 0; fi
  if [ "$DRY_RUN" = 1 ]; then
    dry "npm ci (in cloudflare/slack-relay: installs the pinned wrangler)"
    return 0
  fi
  say "Installing the pinned wrangler into cloudflare/slack-relay/node_modules ..."
  (cd "$RELAY_DIR" && npm ci --no-audit --no-fund)
}

# Sets a Worker secret from stdin; the value never appears in argv or output.
put_secret() {
  local key="$1" value="$2"
  if [ "$DRY_RUN" = 1 ]; then
    dry "wrangler secret put $key --name $NAME (value on stdin, not shown)"
    return 0
  fi
  printf '%s' "$value" | wrangler_cmd secret put "$key" --name "$NAME"
}

new_token() {
  openssl rand -hex 32
}

describe_account() {
  if [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
    say "Cloudflare auth: CLOUDFLARE_API_TOKEN from your shell."
  else
    say "Cloudflare auth: your 'wrangler login' session."
  fi
  if [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
    say "Account: CLOUDFLARE_ACCOUNT_ID from your shell (not stored anywhere)."
  else
    say "Account: the one wrangler picks (it asks when you can reach several)."
  fi
}

# The deploy's own report of where the Worker answers (WRANGLER_OUTPUT_FILE_PATH
# ND-JSON, "deploy" entry, `targets`), preferring the workers.dev URL.
deployed_origin() {
  node -e '
    const fs = require("node:fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
    const targets = lines.map((l) => { try { return JSON.parse(l); } catch { return {}; } })
      .filter((e) => e.type === "deploy").flatMap((e) => e.targets || []);
    const https = targets.filter((t) => /^https:\/\/[A-Za-z0-9.-]+\/?$/.test(t));
    const pick = https.find((t) => /\.workers\.dev\/?$/.test(t)) || https[0] || "";
    process.stdout.write(pick.replace(/\/$/, ""));
  ' "$1" 2>/dev/null || true
}

# First value of KEY in the env file (config.js envFileValue semantics: first
# line wins; one surrounding quote pair stripped, the inside kept verbatim, and a
# quoted value may be followed by ` # comment` that does not end in that quote;
# in an unquoted value a `#` at the start or after whitespace starts a comment).
file_value() {
  local key="$1" line value
  [ -f "$ENV_FILE" ] || return 0
  line="$(grep -m1 -E "^[[:space:]]*$key=" "$ENV_FILE" || true)"
  value="${line#*=}"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  if [[ "$value" =~ ^\"(.*)\"$ || "$value" =~ ^\'(.*)\'$ ]]; then
    value="${BASH_REMATCH[1]}"
  elif [[ "$value" =~ ^\"([^\"]*)\"[[:space:]]+# || "$value" =~ ^\'([^\']*)\'[[:space:]]+# ]]; then
    value="${BASH_REMATCH[1]}"
  else
    # ${value%%…} cuts the longest suffix, i.e. from the FIRST whitespace-then-#.
    if [[ "$value" == \#* ]]; then value=""; else value="${value%%[[:space:]]#*}"; fi
    value="${value%"${value##*[![:space:]]}"}"
  fi
  printf '%s' "$value"
}

existing_env_lines() {
  if [ -f "$ENV_FILE" ]; then grep -c -E "$ENV_KEYS_RE" "$ENV_FILE" || true; else echo 0; fi
}

# ---- the relay pair in the store --------------------------------------------

# A node CLI of this checkout under the env the server weighs: this shell's
# relay pair dropped (the server never reads it, and a stale one would refuse
# every set), and a probe's SLACK_RELAY_ENV_FILE as the only env file.
cli_env() {
  if [ -n "${SLACK_RELAY_ENV_FILE:-}" ]; then
    env -u SLACK_RELAY_URL -u SLACK_RELAY_TOKEN -u REPORT_VIEWER_ENV_FILES SCRIPTORIUM_ENV_FILES="$ENV_FILE" "$@"
  else
    env -u SLACK_RELAY_URL -u SLACK_RELAY_TOKEN "$@"
  fi
}

# The service's state dir as scripts/server.sh finds it (service-env.mjs
# --env: the shell's SCRIPTORIUM_STATE_DIR, else the service plist's, else
# this checkout's default), resolved on first use.
STATE_DIR=""
need_state_dir() {
  [ -z "$STATE_DIR" ] || return 0
  local out
  out="$(cli_env node "$ROOT_DIR/scripts/service-env.mjs" --env)" || die "could not find the state dir (scripts/service-env.mjs --env); nothing changed"
  STATE_DIR="$(eval "$out" && printf '%s' "${STATE_DIR:-}")"
  [ -n "$STATE_DIR" ] || die "scripts/service-env.mjs --env named no STATE_DIR; nothing changed"
}

secrets_cli() { cli_env node "$ROOT_DIR/scripts/secrets.mjs" "$@" --state-dir "$STATE_DIR"; }

# The store's own entry for $1 (slack.relayUrl|slack.relayToken), "" when none
# is stored. The value comes back on fd 3, never argv or a log; any other
# failure dies. need_state_dir first: this runs in a subshell.
stored_value() {
  local err value
  err="$(mktemp "${TMPDIR:-/tmp}/slack-relay-err.XXXXXX")"
  if value="$(secrets_cli get "$1" --stdout-fd 3 3>&1 1>/dev/null 2>"$err")"; then
    rm -f "$err"
    printf '%s' "$value"
    return 0
  fi
  if grep -q " is not stored$" "$err"; then
    rm -f "$err"
    return 0
  fi
  cat "$err" >&2
  rm -f "$err"
  die "could not read $1 from $STATE_DIR/secrets.json"
}

# KEY ($1, SLACK_RELAY_URL or SLACK_RELAY_TOKEN) in the server's order
# (config/secrets.js): the env file's line, else the store. This shell's value
# is not consulted: a terminal the live server spawned keeps a stale one
# across rotations and moves. Sets RELAY_VALUE, and RELAY_FROM to the env
# file, "the store", or "" when neither has it.
relay_value() {
  local key="$1" store_key=slack.relayToken
  [ "$key" != SLACK_RELAY_URL ] || store_key=slack.relayUrl
  RELAY_VALUE="$(file_value "$key")"
  RELAY_FROM="$ENV_FILE"
  if [ -z "$RELAY_VALUE" ]; then
    need_state_dir
    RELAY_VALUE="$(stored_value "$store_key")" || exit 1
    RELAY_FROM="the store"
  fi
  [ -n "$RELAY_VALUE" ] || RELAY_FROM=""
}

# status's KEY: relay_value's, else the shell's (said so). A different shell
# value is only warned about, never shown.
status_value() {
  local key="$1" from_shell="${!1:-}"
  relay_value "$key"
  if [ -n "$RELAY_VALUE" ]; then
    if [ -n "$from_shell" ] && [ "$from_shell" != "$RELAY_VALUE" ]; then
      echo "warning: your shell's $key differs from the one in $RELAY_FROM (stale from before a rotation or move?); using that one, which the server loads on restart." >&2
    fi
  elif [ -n "$from_shell" ]; then
    echo "note: $key is not in $ENV_FILE or the store; using your shell's, which the live server does not load on restart." >&2
    RELAY_VALUE="$from_shell"
    RELAY_FROM="your shell"
  fi
}

# secrets.mjs set of store key $1 to $2 (on stdin), rewriting the lines the
# env file already has for it; $3=--check: the preflight, which writes nothing.
store_set() {
  printf '%s' "$2" | secrets_cli set "$1" --update-existing-env-line "$ENV_FILE" ${3:+"$3"} >/dev/null
}

relay_ws_url() { printf 'wss://%s/relay/connect' "${1#https://}"; }

# wss://host/relay/connect -> https://host/relay/health (ws:// -> http:// for a
# local `wrangler dev`); any query string is dropped.
health_url_from() {
  local url="${1%%\?*}"
  url="${url/#wss:\/\//https://}"
  url="${url/#ws:\/\//http://}"
  printf '%s' "${url%/relay/connect}/relay/health"
}

# The server's rule (slackRelayConfig): wss:// (or https://), and ws:// or
# http:// only to a loopback relay, so the bearer never crosses a network in
# the clear. Dies, before any header is built, on anything else.
require_safe_relay_url() {
  local url="$1" scheme host hostname
  scheme="$(printf '%s' "${url%%://*}" | tr '[:upper:]' '[:lower:]')"
  host="$(url_host "$url")"
  [ -n "$host" ] || die "SLACK_RELAY_URL is not a wss:// URL"
  case "$host" in *@*) die "SLACK_RELAY_URL must not carry credentials" ;; esac
  case "$host" in
    \[*) hostname="${host%%]*}]" ;;
    *) hostname="${host%%:*}" ;;
  esac
  case "$scheme" in
    wss|https) ;;
    ws|http)
      case "$hostname" in
        127.0.0.1|localhost|"[::1]") ;;
        *) die "SLACK_RELAY_URL is $scheme:// to $hostname: the token would cross the network in the clear (the server refuses it too; wss:// required, ws:// only for 127.0.0.1, localhost or [::1])" ;;
      esac
      ;;
    *) die "SLACK_RELAY_URL is not a wss:// URL" ;;
  esac
}

# Sets a fresh RELAY_TOKEN on the Worker, THEN stores the pair (slack.relayUrl
# only when it changes) and rewrites the SLACK_RELAY_* lines the env file
# already has. The store's preflight (set --check) runs before the put, so a
# store that would refuse the pair leaves the Worker's token as it was. ask=0
# when the caller (setup) already asked.
activate_relay() {
  local origin="$1" ask="$2" url lines where file_url stored_url set_url=1 token=""
  url="$(relay_ws_url "$origin")"
  lines="$(existing_env_lines)"
  where="$ENV_FILE has no SLACK_RELAY_* line, so only the store changes"
  [ "$lines" = 0 ] || where="the $lines SLACK_RELAY_* line(s) $ENV_FILE has are rewritten in place (they win over the store; none is added)"
  need_state_dir
  file_url="$(file_value SLACK_RELAY_URL)"
  stored_url="$(stored_value slack.relayUrl)" || exit 1
  if [ "$stored_url" = "$url" ] && { [ -z "$file_url" ] || [ "$file_url" = "$url" ]; }; then set_url=0; fi
  say "Activating sets a new RELAY_TOKEN on Worker '$NAME', then stores SLACK_RELAY_URL=$url"
  say "and SLACK_RELAY_TOKEN (not shown) in $STATE_DIR/secrets.json; $where."
  say "Slack must already deliver to this relay (Socket Mode OFF, Request URL Verified)."
  if [ "$DRY_RUN" = 1 ]; then
    # setup (ask=0) already listed the install before this.
    if [ "$ask" = 1 ]; then
      dry "ask to continue; on No nothing changes"
      ensure_wrangler
    fi
    dry "generate a 64-hex RELAY_TOKEN (openssl rand -hex 32)"
    dry "check the store takes the pair (scripts/secrets.mjs set --check), before the Worker changes"
    put_secret RELAY_TOKEN ""
    if [ "$set_url" = 1 ]; then
      dry "store SLACK_RELAY_URL=$url and SLACK_RELAY_TOKEN=<new token, not shown> (scripts/secrets.mjs set, on stdin; the env file's lines rewritten)"
    else
      dry "store SLACK_RELAY_TOKEN=<new token, not shown> (scripts/secrets.mjs set, on stdin; the env file's line rewritten); SLACK_RELAY_URL=$url is stored already"
    fi
    dry "then: scripts/server.sh restart, and scripts/slack-relay.sh status"
    return 0
  fi
  if [ "$ask" = 1 ] && ! confirm "Activate?"; then
    say "Nothing changed: the Worker's RELAY_TOKEN, the store and $ENV_FILE are as they were."
    return 0
  fi
  # Only after the confirm: No installs nothing (setup already installed it).
  ensure_wrangler
  token="$(new_token)"
  [ "${#token}" -ge 32 ] || die "could not generate a token (openssl rand -hex 32); nothing changed"
  if [ "$set_url" = 1 ]; then store_set slack.relayUrl "$url" --check || die "the store would refuse SLACK_RELAY_URL (above); nothing changed"; fi
  store_set slack.relayToken "$token" --check || die "the store would refuse SLACK_RELAY_TOKEN (above); nothing changed"
  put_secret RELAY_TOKEN "$token"
  if { [ "$set_url" = 1 ] && ! store_set slack.relayUrl "$url"; } || ! store_set slack.relayToken "$token"; then
    token=""
    die "RELAY_TOKEN is new on '$NAME' but the laptop's copy was not stored (above), so the relay refuses the laptop: fix that, then rerun  scripts/slack-relay.sh activate$(name_arg) --url $origin"
  fi
  token=""
  say "RELAY_TOKEN set on '$NAME'; the store holds SLACK_RELAY_URL=$url and the new SLACK_RELAY_TOKEN"
  say "(not shown)$([ "$lines" = 0 ] || printf ', as do the SLACK_RELAY_* line(s) in %s' "$ENV_FILE")."
  say "Restart the laptop server so it uses them (a rotation's secret change already dropped the old link):"
  say "  scripts/server.sh restart"
  say "Then verify: scripts/slack-relay.sh status   (connected: true, buffered near 0)"
  say "and socketDelivery.transport = \"relay\" in GET /api/slack/messages/status."
}

# ---- the Request URL self-test ----------------------------------------------

# 24 random hex characters: a fresh url_verification challenge.
random_hex() { od -An -N12 -tx1 /dev/urandom | tr -d ' \n'; }

# One request to the Worker. Its headers ($1, one per line) reach curl on stdin
# (-H @-), never argv. Sets REPLY_CODE (000: no HTTP answer), REPLY_BODY and
# REPLY_EXIT (curl's exit status).
http_try() {
  local headers="$1" out nl=$'\n'
  shift
  REPLY_EXIT=0
  out="$(printf '%s\n' "$headers" | curl -s --connect-timeout 5 --max-time 10 -H @- -w '\n%{http_code}' "$@")" || REPLY_EXIT=$?
  REPLY_CODE="${out##*"$nl"}"
  REPLY_BODY="${out%"$nl"*}"
  if ! [[ "$REPLY_CODE" =~ ^[0-9]{3}$ ]]; then REPLY_CODE=000 REPLY_BODY=""; fi
}

# Slack's v0 signature: 'v0=' + hex(HMAC-SHA256(secret, 'v0:<ts>:<body>')).
# node reads the secret on stdin (never argv, env or a file).
slack_signature() {
  local secret="$1" ts="$2" body="$3"
  # shellcheck disable=SC2016 # JS template literals, not shell
  printf '%s\n%s\n%s' "$secret" "$ts" "$body" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const [secret, ts, body] = s.split("\n");
      const mac = require("node:crypto").createHmac("sha256", secret).update(`v0:${ts}:${body}`);
      process.stdout.write(`v0=${mac.digest("hex")}`);
    });'
}

# A url_verification as Slack sends it, with a fresh timestamp and challenge per
# try. REPLY_OK=1: HTTP 200 with the challenge echoed. REPLY_CODE=nosig: node
# could not sign.
try_signed_challenge() {
  local origin="$1" secret="$2" ts challenge body sig re
  ts="$(date +%s)"
  challenge="$(random_hex)"
  body="{\"token\":\"slack-relay-self-test\",\"challenge\":\"$challenge\",\"type\":\"url_verification\"}"
  REPLY_OK=0
  sig="$(slack_signature "$secret" "$ts" "$body")" || sig=""
  if ! [[ "$sig" =~ ^v0=[0-9a-f]{64}$ ]]; then REPLY_CODE=nosig REPLY_BODY="" REPLY_EXIT=0; return 0; fi
  http_try "$(printf 'Content-Type: application/json\nX-Slack-Request-Timestamp: %s\nX-Slack-Signature: %s' "$ts" "$sig")" \
    --data-binary "$body" "$origin/slack/events"
  re="\"challenge\"[[:space:]]*:[[:space:]]*\"$challenge\""
  if [ "$REPLY_CODE" = 200 ] && [[ "$REPLY_BODY" =~ $re ]]; then REPLY_OK=1; fi
}

# Without a secret there is nothing to sign: does the Worker answer at all?
try_health() {
  http_try "Accept: text/plain" "$1/relay/health"
  REPLY_OK=0
  if [ "$REPLY_CODE" = 200 ] && [ "$REPLY_BODY" = ok ]; then REPLY_OK=1; fi
}

# The last answer, for a progress or failure line.
reply_summary() {
  local nl=$'\n' first
  case "$REPLY_CODE" in
    000)
      case "$REPLY_EXIT" in
        6) printf 'no HTTP answer (the host does not resolve)' ;;
        7) printf 'no HTTP answer (connection refused)' ;;
        28) printf 'no HTTP answer (timed out)' ;;
        35|51|58|60) printf 'no HTTP answer (TLS error)' ;;
        *) printf 'no HTTP answer (network error %s)' "$REPLY_EXIT" ;;
      esac
      ;;
    nosig) printf 'no request sent: node could not compute the signature' ;;
    *)
      first="${REPLY_BODY%%"$nl"*}"
      printf "HTTP %s '%s'" "$REPLY_CODE" "$(printf '%s' "${first:0:60}" | tr -cd '[:print:]')"
      ;;
  esac
}

# Repeats one try until it passes: "challenge" (try_signed_challenge with the
# secret in $3) or "health" (try_health). No answer, 404, 408, 429 and 5xx are
# retried until SELFTEST_LIVE_S after the first try, a 401 until SELFTEST_AUTH_S
# after the first 401; anything else stops at once. Sets SELFTEST_PASSED (1/0)
# and SELFTEST_SPAN (seconds of that window), and leaves the last REPLY_*.
self_test() {
  local origin="$1" kind="$2" secret="${3:-}" started now said first_401=""
  SELFTEST_PASSED=0
  SELFTEST_SPAN=0
  started="$(date +%s)"
  said="$started"
  while :; do
    if [ "$kind" = challenge ]; then try_signed_challenge "$origin" "$secret"; else try_health "$origin"; fi
    if [ "$REPLY_OK" = 1 ]; then SELFTEST_PASSED=1; return 0; fi
    now="$(date +%s)"
    case "$REPLY_CODE" in
      401)
        first_401="${first_401:-$now}"
        SELFTEST_SPAN=$((now - first_401))
        [ "$SELFTEST_SPAN" -lt "$SELFTEST_AUTH_S" ] || return 0
        ;;
      000|404|408|429|5[0-9][0-9])
        SELFTEST_SPAN=$((now - started))
        [ "$SELFTEST_SPAN" -lt "$SELFTEST_LIVE_S" ] || return 0
        ;;
      *) return 0 ;;
    esac
    if [ $((now - said)) -ge "$SELFTEST_PROGRESS_S" ]; then
      say "  still trying after $((now - started)) s: $(reply_summary)"
      said="$now"
    fi
    sleep "$SELFTEST_PAUSE_S"
  done
}

# What failed, and what to do, once self_test gave up.
selftest_diagnosis() {
  local origin="$1" fix
  fix="scripts/slack-relay.sh signing-secret$(name_arg) --url $origin"
  case "$REPLY_CODE" in
    401)
      say "The Worker refused the signed challenge for $SELFTEST_SPAN s: it holds a different Signing Secret than the"
      say "one just pasted, or none (was it set on Worker '$NAME' of the account wrangler is logged into?"
      say "Is this Mac's clock right? Slack's signatures expire after 5 minutes). Set it again and re-test:"
      say "  $fix"
      ;;
    000|404)
      say "The Worker is not answering at $origin after $SELFTEST_SPAN s. A brand-new workers.dev Worker can answer"
      say "404 (or not resolve) for a few minutes after its first deploy: wait, then re-test with"
      say "  $fix"
      say "(or press Retry next to the Request URL in Slack). Check the host is the one wrangler deployed."
      ;;
    408|429|5[0-9][0-9])
      say "The Worker kept failing for $SELFTEST_SPAN s ($(reply_summary)). 'npx wrangler tail $NAME' in"
      say "cloudflare/slack-relay shows its errors; once it answers, re-test with  $fix"
      ;;
    nosig)
      say "node (Node 20+) must run here to sign the test challenge; fix that, then re-test with  $fix"
      ;;
    *)
      say "That is not the relay Worker's answer: is $origin the Worker wrangler deployed (a redirect,"
      say "a proxy or Cloudflare Access in front of it fails Slack's check too)? Then re-test with"
      say "  $fix"
      ;;
  esac
}

# signing-secret's guard before its put (setup's deploy already chose the
# account): `secret put` reaches Worker $NAME on the account wrangler is logged
# into, and on an account without one creates a draft Worker (wrangler 4.152
# confirms that itself when stdin is not a terminal), while the self-test POSTs
# to $1, which may be a same-named Worker on another account (an account move).
# Shows the account, asks, and requires the Worker there (`secret list` fails
# for a missing one).
check_secret_account() {
  local origin="$1" from="$2"
  if [ "$DRY_RUN" = 1 ]; then
    dry "wrangler whoami (the account the secret goes to), then ask to continue"
    dry "wrangler secret list --name $NAME (stop unless the Worker is on that account: secret put would create one)"
    return 0
  fi
  wrangler_cmd whoami
  say "The secret goes to Worker '$NAME' on the account above; the self-test then POSTs to $origin ($from)."
  if [ "$from" != "--url" ]; then
    say "Answer y only if that host is this account's '$NAME', not a same-named Worker on another account."
  fi
  confirm "Set the Signing Secret on '$NAME' of this account?" hidden || die "aborted; the Signing Secret was not set"
  wrangler_cmd secret list --name "$NAME" > /dev/null \
    || die "Worker '$NAME' is not on this account (or wrangler could not list it; see above): nothing set. Log wrangler into the account that has it (or deploy it there with setup), or pass --url and --name."
}

# Asks for the Slack app's Signing Secret, sets it on the Worker over stdin, and
# self-tests the Request URL with it. A loopback origin is a local `wrangler
# dev`, whose secret comes from .dev.vars: nothing is set, only tested. Every
# answer is read hidden, the re-ask too: a secret pasted at a visible prompt is
# echoed (and kept in a report-viewer terminal's transcript). Enter alone
# explains and asks again; Enter again keeps the Worker's secret and only
# checks that it answers. A y/n-sized answer is not set. $2=1: check the
# account first (check_secret_account; $3 says where the URL came from). Sets
# SECRET_RESULT: verified, kept or failed (with the diagnosis printed), or dry.
signing_secret_flow() {
  local origin="$1" check_account="$2" from="${3:-}" secret="" local_dev=0 empties=0
  local prompt="Paste the Signing Secret (input hidden): "
  if [[ "$origin" =~ $LOOPBACK_ORIGIN_RE ]]; then local_dev=1; fi
  if [ "$DRY_RUN" = 1 ]; then
    dry "ask for the Slack app's Signing Secret (hidden input; Enter alone explains and asks again, hidden; Enter again keeps the Worker's current one)"
    if [ "$local_dev" = 1 ]; then
      dry "set nothing: a local wrangler dev reads SLACK_SIGNING_SECRET from .dev.vars"
    else
      [ "$check_account" = 0 ] || check_secret_account "$origin" "$from"
      put_secret SLACK_SIGNING_SECRET "<pasted>"
    fi
    dry "self-test: POST $origin/slack/events a url_verification signed with it as Slack signs it (node, secret on stdin; a fresh timestamp each try) until HTTP 200 echoes the challenge; no answer/404/5xx retried 5 min, 401 60 s"
    dry "nothing entered: GET $origin/relay/health until 'ok' instead"
    SECRET_RESULT=dry
    return 0
  fi
  say "Slack app settings -> Basic Information -> App Credentials -> Signing Secret"
  say "(not the Client Secret, not the Verification Token)."
  while :; do
    secret=""
    printf '%s' "$prompt" >&2
    read -r -s secret || true
    echo >&2
    secret="${secret#"${secret%%[![:space:]]*}"}"
    secret="${secret%"${secret##*[![:space:]]}"}"
    if [ -z "$secret" ]; then
      empties=$((empties + 1))
      [ "$empties" -lt 2 ] || break
      say "No Signing Secret entered. A Worker that never had one answers every Slack request with 401,"
      say "and Slack's Request URL check fails; Enter alone is only for a Worker that already has it."
      prompt="Paste it (input hidden; Enter again keeps the Worker's current one): "
    elif [ "${#secret}" -lt 16 ]; then
      say "That is too short for a Signing Secret (32 hex characters; a y/n answer?): nothing set."
      empties=1
      prompt="Paste the Signing Secret (input hidden; Enter keeps the Worker's current one): "
    else
      break
    fi
  done
  if [ -z "$secret" ]; then
    say "Signing Secret not changed. Nothing to sign a test challenge with: checking only that the Worker answers ..."
    self_test "$origin" health
    if [ "$SELFTEST_PASSED" = 1 ]; then SECRET_RESULT=kept; return 0; fi
    say "Self-test FAILED: $(reply_summary) from $origin/relay/health."
    selftest_diagnosis "$origin"
    SECRET_RESULT=failed
    return 0
  fi
  if ! [[ "$secret" =~ ^[0-9a-f]{32}$ ]]; then
    say "note: a Signing Secret is 32 hex characters and this is not (a 24-character one is the Verification Token)."
  fi
  if [ "$local_dev" = 1 ]; then
    say "Local Worker: wrangler dev reads SLACK_SIGNING_SECRET from .dev.vars, so nothing is set; testing only."
  else
    [ "$check_account" = 0 ] || check_secret_account "$origin" "$from"
    put_secret SLACK_SIGNING_SECRET "$secret"
  fi
  say "Self-test: POST $origin/slack/events a url_verification signed with that secret, as Slack does."
  say "A new Worker or secret can take minutes to go live: retrying up to ~5 min (Ctrl-C stops; the secret stays set) ..."
  self_test "$origin" challenge "$secret"
  secret=""
  if [ "$SELFTEST_PASSED" = 1 ]; then SECRET_RESULT=verified; return 0; fi
  say "Self-test FAILED: $(reply_summary) from $origin/slack/events."
  selftest_diagnosis "$origin"
  SECRET_RESULT=failed
}

# The self-test's verdict, then the Request URL (setup and signing-secret).
report_request_url() {
  local origin="$1"
  echo
  case "$SECRET_RESULT" in
    verified)
      say "Verified: $origin/slack/events echoed a challenge signed with the pasted secret."
      say "That proves the Worker holds the secret you pasted, not that it is the app's Signing Secret: if"
      say "Slack still says \"didn't respond with the value of the challenge parameter\", the pasted value"
      say "was probably the Client Secret or the Verification Token. Copy Basic Information -> App"
      say "Credentials -> Signing Secret and run  scripts/slack-relay.sh signing-secret$(name_arg) --url $origin"
      ;;
    kept)
      say "Reachable ($origin/relay/health: ok), but not self-tested: no Signing Secret was entered. Slack"
      say "verifies the URL only if the Worker already holds the app's Signing Secret (one that never had"
      say "one answers 401). To set and test it:  scripts/slack-relay.sh signing-secret$(name_arg) --url $origin"
      ;;
    failed)
      say "WARNING: the self-test FAILED (see above), so Slack's Request URL check fails the same way until"
      say "that is fixed. Do not expect \"Verified\" for this URL before a self-test passes:"
      ;;
    dry) dry "print the self-test's verdict, then:" ;;
  esac
  echo
  say "Slack Request URL:  $origin/slack/events"
}

# The Slack side, once the Request URL is proven.
slack_steps() {
  cat <<'EOF'

In the Slack app (https://api.slack.com/apps -> your app):
  1. Socket Mode: turn it OFF.
  2. Event Subscriptions -> Request URL: paste the URL above (or press Retry)
     and wait for "Verified" (Slack sends a signed challenge; the Signing
     Secret is all it needs). Keep the subscribed events as they are and Save
     Changes. From then on events buffer in the relay, even while the laptop
     is off.
EOF
}

if [ -n "$URL_OVERRIDE" ] && ! host_fits_name "$(url_host "$URL_OVERRIDE")"; then
  usage_error "--url $URL_OVERRIDE is not Worker '$NAME' (a workers.dev host is <name>.<subdomain>.workers.dev); pass the matching --name"
fi

# ---- commands ---------------------------------------------------------------

cmd_setup() {
  say "== Slack relay setup: Worker '$NAME' =="
  describe_account
  ensure_wrangler
  if [ "$DRY_RUN" = 1 ]; then
    dry "wrangler whoami (shows the account it will deploy to), then ask to continue"
  else
    wrangler_cmd whoami
    confirm "Deploy '$NAME' to this Cloudflare account?" || die "aborted; nothing deployed"
  fi

  local origin="$URL_OVERRIDE" out_file
  if [ "$DRY_RUN" = 1 ]; then
    dry "wrangler deploy --name $NAME (in cloudflare/slack-relay; its workers.dev URL is read from the deploy's output file)"
    [ -n "$origin" ] || origin="https://$NAME.<your-workers-subdomain>.workers.dev"
  else
    out_file="$(mktemp "${TMPDIR:-/tmp}/slack-relay-deploy.XXXXXX")"
    WRANGLER_OUTPUT_FILE_PATH="$out_file" wrangler_cmd deploy --name "$NAME"
    [ -n "$origin" ] || origin="$(deployed_origin "$out_file")"
    rm -f "$out_file"
    if [ -z "$origin" ]; then
      read -r -p "Paste the Worker's https:// URL from the deploy output above (the Signing Secret is asked next, hidden): " origin || true
      origin="${origin%/}"
      [[ "$origin" =~ ^https://[A-Za-z0-9.-]+$ ]] || die "not an https://<host> URL; rerun with --url"
    fi
  fi
  # wrangler's deploy output shows the bare workers.dev URL; Slack needs the path.
  say "The Slack Request URL is printed after the self-test below and ends in /slack/events."

  signing_secret_flow "$origin" 0
  printf '\n%s\n' "$PLAN_NOTE"
  report_request_url "$origin"
  if [ "$SECRET_RESULT" = failed ]; then
    say "Nothing written; the laptop stays on Socket Mode. Once a self-test passes and Slack shows"
    say "Verified, run  scripts/slack-relay.sh activate$(name_arg) --url $origin"
    exit 1
  fi
  slack_steps
  say "The laptop stays on Socket Mode until you activate it."
  relay_value SLACK_RELAY_URL
  if [ "$(url_host "$RELAY_VALUE")" = "$(url_host "$origin")" ]; then
    say "SLACK_RELAY_URL (in $RELAY_FROM) already points the laptop at this relay: answer N to keep its token."
  fi
  if [ "$DRY_RUN" = 1 ]; then
    dry "ask: Slack shows Verified and Socket Mode is off? Activate the laptop now? On y:"
    activate_relay "$origin" 0
    return 0
  fi
  if confirm "Slack shows Verified and Socket Mode is off? Activate the laptop now?"; then
    activate_relay "$origin" 0
  else
    say "Nothing written; the laptop stays on Socket Mode. Once Slack shows Verified, run"
    say "  scripts/slack-relay.sh activate$(name_arg) --url $origin"
  fi
}

# Only the Signing Secret (and its self-test), no deploy: for a secret that was
# never set, mistyped, or rotated in Slack. The Worker's URL: --url, else the
# relay host the server reads (relay_value) when it is a plain https host
# fitting this Worker, else asked for. Before the put, the account check
# (check_secret_account). Nothing is stored locally.
cmd_signing_secret() {
  say "== Slack Signing Secret: Worker '$NAME' =="
  local origin="$URL_OVERRIDE" from="--url" env_url env_origin
  if [ -z "$origin" ]; then
    relay_value SLACK_RELAY_URL
    env_url="$RELAY_VALUE"
    env_origin="https://$(url_host "$env_url")"
    case "$env_url" in
      wss://*)
        if [[ "$env_origin" =~ $HTTPS_ORIGIN_RE ]] && host_fits_name "$(url_host "$env_url")"; then
          origin="$env_origin"
          from="from SLACK_RELAY_URL in $RELAY_FROM"
          say "Worker URL: $origin ($from)"
        fi
        ;;
    esac
  fi
  if [ -z "$origin" ] && [ "$DRY_RUN" = 1 ]; then
    dry "ask for the Worker's URL (https://<worker host>; the Request URL setup printed works too)"
    origin="https://$NAME.<your-workers-subdomain>.workers.dev"
    from="the URL entered"
  elif [ -z "$origin" ]; then
    say "First the Worker's URL (shown as you type it); the Signing Secret is asked next, hidden."
    printf "Worker URL (https://<worker host>; the Request URL setup printed works too): " >&2
    read -r origin || true
    origin="${origin%/}"
    origin="${origin%/slack/events}"
    [[ "$origin" =~ $HTTPS_ORIGIN_RE ]] || die "not an https://<host> URL; rerun with --url https://<worker host>"
    host_fits_name "$(url_host "$origin")" || die "$origin is not Worker '$NAME' (<name>.<subdomain>.workers.dev); pass the matching --name"
    from="the URL entered"
  fi
  local check_account=0
  if ! [[ "$origin" =~ $LOOPBACK_ORIGIN_RE ]]; then
    describe_account
    ensure_wrangler
    check_account=1
  fi

  signing_secret_flow "$origin" "$check_account" "$from"
  report_request_url "$origin"
  case "$SECRET_RESULT" in
    failed) exit 1 ;;
    kept) say "Nothing changed: the Worker keeps its current Signing Secret." ;;
    *)
      # Slack cannot reach a local Worker, and activate takes https only.
      if [[ "$origin" =~ $LOOPBACK_ORIGIN_RE ]]; then return 0; fi
      slack_steps
      relay_value SLACK_RELAY_URL
      if [ "$(url_host "$RELAY_VALUE")" != "$(url_host "$origin")" ]; then
        say "Once Slack shows Verified:  scripts/slack-relay.sh activate$(name_arg) --url $origin"
      fi
      ;;
  esac
}

# The pair the server reads (status_value), shown as the relay's host only.
cmd_status() {
  local url url_from token health
  status_value SLACK_RELAY_URL
  url="$RELAY_VALUE"
  url_from="$RELAY_FROM"
  status_value SLACK_RELAY_TOKEN
  token="$RELAY_VALUE"
  [ -n "$url" ] || die "SLACK_RELAY_URL is not set in $ENV_FILE or the store (run setup, then activate)"
  require_safe_relay_url "$url"
  health="$(health_url_from "$url")"
  say "Relay: $(url_host "$url") (SLACK_RELAY_URL from $url_from)"
  if [ "$DRY_RUN" = 1 ]; then
    dry "GET $health with the bearer token (header on stdin, not shown)"
    return 0
  fi
  [ -n "$token" ] || die "SLACK_RELAY_TOKEN is not set in $ENV_FILE or the store"
  local body
  body="$(printf 'Authorization: Bearer %s\n' "$token" | curl -sS --max-time 15 -H @- "$health")" || die "could not reach $health"
  token=""
  if [ "$body" = "ok" ]; then
    die "the relay answered but refused the token: SLACK_RELAY_TOKEN does not match the Worker's RELAY_TOKEN (scripts/slack-relay.sh activate sets a new pair)"
  fi
  # shellcheck disable=SC2016 # JS template literal, not shell
  printf '%s' "$body" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try {
        const h = JSON.parse(s);
        for (const k of ["oldestReceivedAt", "lastEventAt", "lastAckAt"]) {
          if (typeof h[k] === "number") h[k] = `${new Date(h[k]).toISOString()} (${h[k]})`;
        }
        console.log(JSON.stringify(h, null, 2));
      } catch { console.log(s); }
    });'
}

# Also `rotate-token`: the same steps for a Worker that already has a token.
cmd_activate() {
  local origin
  if [ -n "$URL_OVERRIDE" ]; then
    origin="$URL_OVERRIDE"
  else
    relay_value SLACK_RELAY_URL
    case "$RELAY_VALUE" in
      wss://*) origin="https://$(url_host "$RELAY_VALUE")" ;;
      *) die "no wss:// SLACK_RELAY_URL in $ENV_FILE or the store; pass --url https://<worker host> (setup prints it)" ;;
    esac
    host_fits_name "${origin#https://}" \
      || die "SLACK_RELAY_URL (${origin#https://}, in $RELAY_FROM) is not Worker '$NAME'; pass the matching --name, or --url"
  fi
  say "== Activate the relay for the laptop: Worker '$NAME' =="
  describe_account
  activate_relay "$origin" 1
}

cmd_teardown() {
  say "== Teardown: delete Worker '$NAME' and its buffered events =="
  describe_account
  say "Do this last. Rollback: first remove the relay pair and restart the laptop server, then"
  say "turn Socket Mode ON in Slack (docs/agents/slack-relay.md, Roll back); this deletes the"
  say "Worker before it offers to remove a pair still there. Account move: first switch Slack's"
  say "Request URL to the new relay. Otherwise Slack's deliveries fail and it may disable the app's events."
  # Is the pair the server reads this Worker's? With --url exactly that host,
  # else a workers.dev host named after it (shown before asking: another
  # account can have a Worker of the same name, the new one after an account
  # move).
  local env_host env_from lines stored_url stored_token stored=0 owned=0
  relay_value SLACK_RELAY_URL
  env_host="$(url_host "$RELAY_VALUE")"
  env_from="${RELAY_FROM:-neither}"
  lines="$(existing_env_lines)"
  need_state_dir
  stored_url="$(stored_value slack.relayUrl)" || exit 1
  stored_token="$(stored_value slack.relayToken)" || exit 1
  [ -z "$stored_url$stored_token" ] || stored=1
  stored_token=""
  if [ -n "$URL_OVERRIDE" ]; then
    if [ "$env_host" = "$(url_host "$URL_OVERRIDE")" ]; then owned=1; fi
  else
    case "$env_host" in *.workers.dev) if host_fits_name "$env_host"; then owned=1; fi ;; esac
  fi
  if [ "$DRY_RUN" = 1 ]; then
    dry "ask you to type '$NAME' to confirm"
    ensure_wrangler
    dry "wrangler delete --name $NAME (in cloudflare/slack-relay)"
    if [ "$lines" = 0 ] && [ "$stored" = 0 ]; then
      dry "nothing to remove: no relay pair in the store and no SLACK_RELAY_* line in $ENV_FILE"
    elif [ "$owned" = 1 ]; then
      dry "check the store would take the removal (scripts/secrets.mjs unset --check), before the delete"
      dry "ask, then remove the relay pair pointing to $env_host: scripts/secrets.mjs unset slack.relayUrl slack.relayToken in $STATE_DIR/secrets.json, and the $lines SLACK_RELAY_* line(s) in $ENV_FILE"
    else
      dry "leave the relay pair alone: its SLACK_RELAY_URL (${env_host:-none}, in $env_from) is not this Worker's"
    fi
    return 0
  fi
  local typed=""
  read -r -p "Type the Worker name ($NAME) to delete it: " typed || true
  [ "$typed" = "$NAME" ] || die "name did not match; nothing deleted"
  # Only after the name matched: a typo installs nothing.
  ensure_wrangler
  # A store that would refuse the removal (newer, unreadable, the import still
  # to run) refuses before the delete, not after it.
  if [ "$owned" = 1 ] && { [ "$lines" != 0 ] || [ "$stored" = 1 ]; }; then
    secrets_cli unset slack.relayUrl slack.relayToken --update-existing-env-line "$ENV_FILE" --check >/dev/null \
      || die "the store would not take the relay pair's removal (above); nothing deleted"
  fi
  wrangler_cmd delete --name "$NAME"
  if [ "$lines" = 0 ] && [ "$stored" = 0 ]; then return 0; fi
  if [ "$owned" = 0 ]; then
    say "SLACK_RELAY_URL (${env_host:-none}, in $env_from) is not this Worker's: it points to a different"
    say "relay (for a custom domain, pass --url). The relay pair stays as it is."
    return 0
  fi
  [ -n "$URL_OVERRIDE" ] || say "SLACK_RELAY_URL (in $env_from) is on $env_host. Answer y only if that is the Worker just deleted, not a same-named one on another account."
  if confirm "Remove the relay pair from the store and its SLACK_RELAY_* lines from $ENV_FILE?"; then
    secrets_cli unset slack.relayUrl slack.relayToken --update-existing-env-line "$ENV_FILE" >/dev/null \
      || die "the Worker is deleted, but the relay pair was not removed (above): fix that, then run  node scripts/secrets.mjs unset slack.relayUrl slack.relayToken --update-existing-env-line \"$ENV_FILE\" --state-dir \"$STATE_DIR\""
    say "Removed. Finish the rollback in this order:"
    say "  1. scripts/server.sh restart        (the laptop goes back to Socket Mode)"
    say "  2. Slack app -> Socket Mode: ON     (only after the restart)"
  else
    say "Left the relay pair as it is."
  fi
}

case "$COMMAND" in
  setup) cmd_setup ;;
  signing-secret) cmd_signing_secret ;;
  activate|rotate-token) cmd_activate ;;
  status) cmd_status ;;
  teardown) cmd_teardown ;;
esac
