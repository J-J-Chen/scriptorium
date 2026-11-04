#!/bin/sh
[ -n "${1:-}" ] || exit 0
url="$1"
body="$(cat 2>/dev/null || true)"
record=""
spool_key=""
if [ -n "${REPORT_VIEWER_SIGNAL_SPOOL_DIR:-}" ]; then
  d="$REPORT_VIEWER_SIGNAL_SPOOL_DIR"
  if mkdir -p "$d" 2>/dev/null; then
    f="$(mktemp "$d/sig.XXXXXXXXXX" 2>/dev/null || true)"
    if [ -n "$f" ] && { printf '%s\n' "$url"; printf %s "$body"; } > "$f" 2>/dev/null && mv -f "$f" "$f.pending" 2>/dev/null; then
      record="$f.pending"
      spool_key="${record##*/}"
      spool_key="${spool_key%.pending}"
    elif [ -n "$f" ]; then
      rm -f "$f" 2>/dev/null || true
    fi
  fi
fi
auth="${SCRIPTORIUM_API_TOKEN_HEADER:-${REPORT_VIEWER_SIGNAL_SPOOL_DIR%/*}/api-token.header}"
[ -r "$auth" ] || auth=/dev/null
printf %s "$body" | curl -fs -m 2 -X POST "$url" -H "@$auth" -H "content-type: application/json" -H "x-report-viewer-signal-spool: $spool_key" --data-binary @- >/dev/null 2>&1
rc=$?
if [ -n "$record" ]; then
  if [ "$rc" -eq 0 ]; then
    rm -f "$record" 2>/dev/null || true
  else
    mv -f "$record" "${record%.pending}.spool" 2>/dev/null || true
fi
fi
exit 0
