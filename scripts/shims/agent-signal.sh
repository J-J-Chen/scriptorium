#!/bin/sh
[ -n "${REPORT_VIEWER_SIGNAL_URL:-}" ] || exit 0
if [ "${1:-done}" = "waiting" ]; then
  url="$REPORT_VIEWER_SIGNAL_URL?type=claude-notification"
  if [ -n "${REPORT_VIEWER_AGENT_INVOCATION_TOKEN:-}" ]; then
    url="$url&invocation=$REPORT_VIEWER_AGENT_INVOCATION_TOKEN"
  fi
  "{{SIGNAL_POST}}" "$url"
  exit 0
fi
if [ "${1:-done}" = "done" ]; then
  url="$REPORT_VIEWER_SIGNAL_URL?type=legacy-done"
  if [ -n "${REPORT_VIEWER_AGENT_INVOCATION_TOKEN:-}" ]; then
    url="$url&invocation=$REPORT_VIEWER_AGENT_INVOCATION_TOKEN"
  fi
  if [ -n "${2:-}" ]; then
    printf %s "$2" | "{{SIGNAL_POST}}" "$url"
  else
    "{{SIGNAL_POST}}" "$url"
  fi
  exit 0
fi
if [ "${1:-done}" = "running" ]; then
  url="$REPORT_VIEWER_SIGNAL_URL?type=running"
  if [ -n "${REPORT_VIEWER_AGENT_INVOCATION_TOKEN:-}" ]; then
    url="$url&invocation=$REPORT_VIEWER_AGENT_INVOCATION_TOKEN"
  fi
  "{{SIGNAL_POST}}" "$url"
  exit 0
fi
url="$REPORT_VIEWER_SIGNAL_URL?type=${1:-done}"
if [ -n "${REPORT_VIEWER_AGENT_INVOCATION_TOKEN:-}" ]; then
  url="$url&invocation=$REPORT_VIEWER_AGENT_INVOCATION_TOKEN"
fi
auth="${SCRIPTORIUM_API_TOKEN_HEADER:-${REPORT_VIEWER_SIGNAL_SPOOL_DIR%/*}/api-token.header}"
[ -r "$auth" ] || auth=/dev/null
curl -s -m 2 -X POST "$url" -H "@$auth" >/dev/null 2>&1 || true
exit 0
