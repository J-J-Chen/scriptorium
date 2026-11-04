# Shell startup (zsh, 0.7d)

Moved verbatim from [terminal-backend.md](../agents/terminal-backend.md#the-shell-env-child-env)
(phase 5 increment 5.20, to fit its size cap; only the relative link changed); that
doc owns it and its gate rows.

**Shell startup (0.7d).** `ZDOTDIR` is the generated
`.viewer-bin/zdotdir`, so zsh never reads the user's own startup files itself.
The generated `.zshenv` saves our `ZDOTDIR`, sources `~/.zshenv` when readable
with `ZDOTDIR` unset (as plain zsh runs it: a guarded `${ZDOTDIR:-…}` bootstrap
that sources `$ZDOTDIR/.zshenv` would otherwise re-enter ours forever), records
a non-empty `ZDOTDIR` that file set as `__rv_user_zdotdir`, and re-exports ours
(a nested `zsh` keeps the integration). The generated `.zshrc` sources
`${__rv_user_zdotdir:-$HOME}/.zshrc`; with a recorded dir, the user's `ZDOTDIR`
is in place while it runs. Without one, `~/.zshrc` still runs under ours, as
before (the history and `.zcompdump` that macOS's `/etc/zshrc` and compinit key
off `ZDOTDIR` stay in the generated dir; a framework that looks under
`${ZDOTDIR:-$HOME}` from `~/.zshrc` misses, a known residual). `.zprofile` and
`.zlogin` still come only from the generated dir. The integration (agent status, cwd, hooks) is zsh-only: the FE shows
"Shell integration … needs zsh" once per browser (`localStorage`
`report-viewer-non-zsh-notice-v1`) when any terminal summary's `shell` is not
zsh (`public/js/terminals.js` `noticeNonZshShell`, from
`updateTerminalInventory`). Gates: `probe-viewer-bin` (the golden pair plus a
real `zsh -i`: a user `ZDOTDIR`, none, the guarded bootstrap, `unset ZDOTDIR`), `scripts/probe-all.sh
terminal-env` (a fixture `~/.zshenv` export reaches the shell), `probe-fe-smoke`
E6. `shellIntegration` and the agent launches' zsh: [platform.md](../agents/platform.md).
