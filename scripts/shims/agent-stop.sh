#!/bin/sh
[ -n "${REPORT_VIEWER_SIGNAL_URL:-}" ] || exit 0
url="$REPORT_VIEWER_SIGNAL_URL?type=stop"
if [ -n "${REPORT_VIEWER_AGENT_INVOCATION_TOKEN:-}" ]; then
  url="$url&invocation=$REPORT_VIEWER_AGENT_INVOCATION_TOKEN"
fi
body="$(cat 2>/dev/null || true)"
fenced=""
if fenced="$(printf %s "$body" | "{{NODE}}" "{{CLAUDE_STOP_FENCE}}" 2>/dev/null)" && [ -n "$fenced" ]; then
  body="$fenced"
fi
printf %s "$body" | "{{SIGNAL_POST}}" "$url"
if [ -n "${REPORT_VIEWER_CLAUDE_SESSION_SOCKET:-}" ]; then
  printf %s "$body" | "$REPORT_VIEWER_NODE" "$REPORT_VIEWER_CLAUDE_SESSION_HOOK" Stop >/dev/null 2>&1 || true
fi
exit 0
