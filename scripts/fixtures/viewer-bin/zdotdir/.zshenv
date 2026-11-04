__rv_zdotdir="$ZDOTDIR"
if [ -r "$HOME/.zshenv" ]; then
  unset ZDOTDIR
  source "$HOME/.zshenv"
  if [ -n "${ZDOTDIR:-}" ] && [ "$ZDOTDIR" != "$__rv_zdotdir" ]; then
    typeset -g __rv_user_zdotdir="$ZDOTDIR"
  fi
fi
export ZDOTDIR="$__rv_zdotdir"
unset __rv_zdotdir
unset NO_COLOR
export LANG="${LANG:-en_US.UTF-8}"
export LC_CTYPE="${LC_CTYPE:-en_US.UTF-8}"
export PATH="$REPORT_VIEWER_BIN_DIR:$PATH"
