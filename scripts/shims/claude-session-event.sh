#!/bin/sh
# Claude UserPromptSubmit / StopFailure. Must print NOTHING and always exit 0:
# a UserPromptSubmit hook's stdout is injected into the model's context and
# exit 2 blocks and erases the prompt. Claude awaits this hook before sending
# the prompt, so the post is synchronous through the write-ahead helper (a
# refused or 503 delivery stays journaled for redelivery). StopFailure (a root
# turn an API error ended instead of a Stop) posts the same way; Claude does
# not await it.
event="${1:-}"
body="$(cat 2>/dev/null || true)"
case "$event" in
  UserPromptSubmit) signal_type="claude-submit" ;;
  StopFailure) signal_type="claude-stop-failure" ;;
  *) signal_type="" ;;
esac
if [ -n "$signal_type" ] && [ -n "${REPORT_VIEWER_SIGNAL_URL:-}" ]; then
  url="$REPORT_VIEWER_SIGNAL_URL?type=$signal_type"
  if [ -n "${REPORT_VIEWER_AGENT_INVOCATION_TOKEN:-}" ]; then
    url="$url&invocation=$REPORT_VIEWER_AGENT_INVOCATION_TOKEN"
  fi
  printf %s "$body" | "{{SIGNAL_POST}}" "$url" >/dev/null 2>&1
fi
[ -n "${REPORT_VIEWER_CLAUDE_SESSION_SOCKET:-}" ] || exit 0
[ -n "${REPORT_VIEWER_CLAUDE_SESSION_HOOK:-}" ] || exit 0
printf %s "$body" | "{{NODE}}" "$REPORT_VIEWER_CLAUDE_SESSION_HOOK" "$event" >/dev/null 2>&1
exit 0
