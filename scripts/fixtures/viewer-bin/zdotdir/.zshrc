if [ -r "${__rv_user_zdotdir:-$HOME}/.zshrc" ]; then
  __rv_zdotdir="$ZDOTDIR"
  [ -z "${__rv_user_zdotdir:-}" ] || ZDOTDIR="$__rv_user_zdotdir"
  source "${__rv_user_zdotdir:-$HOME}/.zshrc"
  export ZDOTDIR="$__rv_zdotdir"
  unset __rv_zdotdir
fi
unset NO_COLOR
export LANG="${LANG:-en_US.UTF-8}"
export LC_CTYPE="${LC_CTYPE:-en_US.UTF-8}"
unsetopt prompt_sp 2>/dev/null
autoload -Uz add-zsh-hook 2>/dev/null
typeset -gi __rv_invocation_seq=0
__rv_preexec(){ (( __rv_invocation_seq += 1 )); typeset -gx REPORT_VIEWER_AGENT_INVOCATION_TOKEN="rv_$$-${SECONDS}-${__rv_invocation_seq}-${RANDOM}-${RANDOM}"; printf '\e]777;rv;preexec2;%s;%s\a' "$REPORT_VIEWER_AGENT_INVOCATION_TOKEN" "$1"; [ -z "${3-}" ] || { local __rv_cmd="${3%%$'\n'*}"; __rv_cmd="${__rv_cmd//[$'\a\e\r\t']/ }"; printf '\e]777;rv;cmd3;%s;%s\a' "$REPORT_VIEWER_AGENT_INVOCATION_TOKEN" "${__rv_cmd:0:4096}"; }; }
__rv_precmd(){ local __rv_status=$?; printf '\e]777;rv;pwd;%s\a' "$PWD"; printf '\e]777;rv;precmd;%s\a' "$__rv_status"; }
export PATH="$REPORT_VIEWER_BIN_DIR:$PATH"
__rv_which(){ local __rv_hit; for __rv_hit in ${(f)"$(whence -ap -- "$1" 2>/dev/null)"}; do [ -x "${__rv_hit:h}/rv-signal-post" ] || { print -r -- "$__rv_hit"; return 0; }; done; return 1; }
# Each wrapper takes REPORT_VIEWER_REAL_X only as an absolute path: `command`
# looks a bare name up on PATH, where this dir's file shims come first.
__rv_codex(){ local __rv_real="${REPORT_VIEWER_REAL_CODEX:-}" __rv_sub="" __rv_nested=""; { [[ "$__rv_real" == /* ]] && [ -x "$__rv_real" ]; } || __rv_real="$(__rv_which codex)" || { print -ru2 -- "codex: not found on PATH"; return 127; }; case "${1:-}" in resume|fork|review|exec|e) __rv_sub="$1"; shift ;; esac; case "$__rv_sub" in exec|e) case "${1:-}" in resume|fork|review) __rv_nested="$1"; shift ;; esac ;; esac; set -- -c 'model_reasoning_effort="ultra"' -c 'tui.status_line=["model-with-reasoning","context-remaining"]' -c 'tui.terminal_title=[]' -c 'notify=[]' -c 'hooks.SessionStart=[{hooks=[{type="command",command="'\''/private/tmp/rv-viewer-bin-fixture/bin/agent-session'\'' codex-session-start",timeout=5}]}]' -c 'hooks.Stop=[{hooks=[{type="command",command="'\''/private/tmp/rv-viewer-bin-fixture/bin/codex-stop'\''",timeout=5}]}]' -c 'hooks.state={"/<session-flags>/config.toml:session_start:0:0"={trusted_hash="sha256:474a5136978dfc0a8b98ccaea339056487fdc501957bf2c111d3f70fcb839e5e"},"/<session-flags>/config.toml:stop:0:0"={trusted_hash="sha256:ce5a11f4a9414fa1652ada1ac65efe364c9888f5c1650f41dbd3cdd7c22bfdb6"}}' "$@"; [ -z "$__rv_nested" ] || set -- "$__rv_nested" "$@"; [ -z "$__rv_sub" ] || set -- "$__rv_sub" "$@"; command "$__rv_real" "$@"; }
functions[codex]=$functions[__rv_codex]
__rv_claude(){
  local __rv_real="${REPORT_VIEWER_REAL_CLAUDE:-}"
  { [[ "$__rv_real" == /* ]] && [ -x "$__rv_real" ]; } || __rv_real="$(__rv_which claude)" || { print -ru2 -- "claude: not found on PATH"; return 127; }
  if [ -n "${REPORT_VIEWER_CLAUDE_ACCOUNTS_URL:-}" ] && [ -r "${REPORT_VIEWER_CLAUDE_SESSION_RUNNER:-}" ]; then
    REPORT_VIEWER_REAL_CLAUDE="$__rv_real" command "$REPORT_VIEWER_NODE" "$REPORT_VIEWER_CLAUDE_SESSION_RUNNER" --settings "$REPORT_VIEWER_CLAUDE_SETTINGS" "$@"
  else
    command "$__rv_real" --settings "$REPORT_VIEWER_CLAUDE_SETTINGS" "$@"
  fi
}
functions[claude]=$functions[__rv_claude]
if [ -n "${REPORT_VIEWER_REAL_AGENT:-}" ]; then
  __rv_cursor(){ local __rv_name="$1" __rv_real="${REPORT_VIEWER_REAL_AGENT:-}"; shift; if [[ "$__rv_real" == /* ]] && [ -x "$__rv_real" ]; then command "$__rv_real" --plugin-dir "$REPORT_VIEWER_CURSOR_PLUGIN" "$@"; else __rv_real="$(__rv_which "$__rv_name")" || { print -ru2 -- "$__rv_name: not found on PATH"; return 127; }; command "$__rv_real" "$@"; fi; }
  __rv_agent(){ __rv_cursor agent "$@"; }
  functions[agent]=$functions[__rv_agent]
  __rv_cursor_agent(){ __rv_cursor cursor-agent "$@"; }
  functions[cursor-agent]=$functions[__rv_cursor_agent]
fi
add-zsh-hook preexec __rv_preexec 2>/dev/null
add-zsh-hook precmd __rv_precmd 2>/dev/null
printf '\e]777;rv;ready\a'
if [ "$REPORT_VIEWER_REPLAYED" = "1" ]; then
  printf '\e[?9l\e[?1000l\e[?1002l\e[?1003l\e[?1005l\e[?1015l\e[?1006l\e[?1016l\e[?1004l\e[?2004l\e[?1l\e[?66l\e>\e7\e[?47;1047;1049l\e8'
elif [ -n "$REPORT_VIEWER_REPLAYED" ]; then
  printf '\e[2J\e[H'
fi
export REPORT_VIEWER_REPLAYED=""
if [ -n "${REPORT_VIEWER_AGENT_LAUNCH_FILE:-}" ]; then
  typeset __rv_launch_file="$REPORT_VIEWER_AGENT_LAUNCH_FILE"
  typeset __rv_launch_id="$REPORT_VIEWER_AGENT_LAUNCH_ID"
  typeset __rv_launch_cwd="$REPORT_VIEWER_AGENT_LAUNCH_CWD"
  typeset __rv_launch_provider="$REPORT_VIEWER_AGENT_LAUNCH_PROVIDER"
  typeset __rv_launch_node="$REPORT_VIEWER_AGENT_LAUNCH_NODE"
  typeset __rv_launch_helper="$REPORT_VIEWER_AGENT_LAUNCH_HELPER"
  unset REPORT_VIEWER_AGENT_LAUNCH_FILE REPORT_VIEWER_AGENT_LAUNCH_ID REPORT_VIEWER_AGENT_LAUNCH_CWD
  unset REPORT_VIEWER_AGENT_LAUNCH_PROVIDER REPORT_VIEWER_AGENT_LAUNCH_NODE REPORT_VIEWER_AGENT_LAUNCH_HELPER
  if builtin cd -- "$__rv_launch_cwd"; then
    typeset __rv_launch_command
    __rv_launch_command="$("$__rv_launch_node" "$__rv_launch_helper" --claim "$__rv_launch_file" "$__rv_launch_id")"
    if [ $? -eq 0 ] && [ -n "$__rv_launch_command" ]; then
      # Startup eval does not run zsh's interactive preexec hook itself. Bind
      # the usual provider invocation before the provider's SessionStart hook.
      __rv_preexec "$__rv_launch_provider"
      eval "$__rv_launch_command"
    fi
    unset __rv_launch_command
  else
    printf '\r\nreport-viewer: review checkout is unavailable.\r\n'
  fi
  unset __rv_launch_file __rv_launch_id __rv_launch_cwd __rv_launch_provider __rv_launch_node __rv_launch_helper
fi
if [ -n "${REPORT_VIEWER_AGENT_RESUME_NOTICE:-}" ]; then
  printf '\r\nreport-viewer: %s\r\n' "$REPORT_VIEWER_AGENT_RESUME_NOTICE"
  export REPORT_VIEWER_AGENT_RESUME_NOTICE=""
fi
if [ -n "${REPORT_VIEWER_AGENT_RESUME_COMMAND:-}" ]; then
  typeset __rv_agent_resume_command="$REPORT_VIEWER_AGENT_RESUME_COMMAND"
  export REPORT_VIEWER_AGENT_RESUME_COMMAND=""
  if [ -n "${REPORT_VIEWER_AGENT_RESUME_CWD:-}" ]; then
    builtin cd -- "$REPORT_VIEWER_AGENT_RESUME_CWD" 2>/dev/null || true
  fi
  export REPORT_VIEWER_AGENT_RESUME_CWD=""
  eval "$__rv_agent_resume_command"
  "$REPORT_VIEWER_BIN_DIR/agent-signal" resume-exited
  export REPORT_VIEWER_AGENT_INVOCATION_TOKEN=""
  unset __rv_agent_resume_command
fi
