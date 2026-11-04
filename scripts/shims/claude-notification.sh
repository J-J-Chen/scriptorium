#!/bin/sh
[ -n "${REPORT_VIEWER_SIGNAL_URL:-}" ] || exit 0
url="$REPORT_VIEWER_SIGNAL_URL?type=claude-notification"
if [ -n "${REPORT_VIEWER_AGENT_INVOCATION_TOKEN:-}" ]; then
  url="$url&invocation=$REPORT_VIEWER_AGENT_INVOCATION_TOKEN"
fi
"{{SIGNAL_POST}}" "$url"
exit 0
