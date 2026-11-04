#!/bin/sh
[ -n "${REPORT_VIEWER_SIGNAL_URL:-}" ] || exit 0
case "${1:-}" in codex-session-start|claude-session-start|cursor-session-start) ;; *) exit 0 ;; esac
url="$REPORT_VIEWER_SIGNAL_URL?type=$1"
if [ -n "${REPORT_VIEWER_AGENT_INVOCATION_TOKEN:-}" ]; then
  url="$url&invocation=$REPORT_VIEWER_AGENT_INVOCATION_TOKEN"
fi
auth="${SCRIPTORIUM_API_TOKEN_HEADER:-${REPORT_VIEWER_SIGNAL_SPOOL_DIR%/*}/api-token.header}"
[ -r "$auth" ] || auth=/dev/null
if [ "$1" = "claude-session-start" ] && [ -n "${REPORT_VIEWER_CLAUDE_SESSION_SOCKET:-}" ]; then
  body="$(cat 2>/dev/null || true)"
  printf %s "$body" | curl -s -m 2 -X POST "$url" -H "@$auth" -H "content-type: application/json" --data-binary @- >/dev/null 2>&1 || true
  printf %s "$body" | "$REPORT_VIEWER_NODE" "$REPORT_VIEWER_CLAUDE_SESSION_HOOK" SessionStart >/dev/null 2>&1 || true
else
  curl -s -m 2 -X POST "$url" -H "@$auth" -H "content-type: application/json" --data-binary @- >/dev/null 2>&1 || true
fi
exit 0
