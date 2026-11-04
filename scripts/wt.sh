#!/usr/bin/env bash
# Worktree helper for parallel development.
#
# Each worktree is an isolated checkout (its own branch + files) so multiple
# agents/features can build in parallel without colliding. node_modules and
# .env.local are shared from the main checkout via symlink (no reinstall of the
# native node-pty module), and every worktree gets a stable, unique dev PORT.
# Never run npm ci/install through that node_modules link: npm empties the
# link's target, the main checkout's (live) install. A dependency change takes
# `own-deps` first.
#
# Usage:
#   scripts/wt.sh new <name>       # create worktree + branch wt/<name>
#   scripts/wt.sh list             # list worktrees
#   scripts/wt.sh rm <name>        # remove worktree + branch
#   scripts/wt.sh port <name>      # print the dev PORT assigned to <name>
#   scripts/wt.sh own-deps <name>  # give <name> its own node_modules: unlink
#                                  # the shared one (the link only), npm ci there
#
# own-deps refuses (exit 1, nothing changed) a name with a slash, ".." or a
# leading "-", a dir that is not a linked worktree of this repo at its top
# level (a git dir is not), the main checkout, a worktree with no package.json
# (npm would walk up to a parent's), or no npm on PATH. npm runs inside the
# worktree, and only once its node_modules is not a link and does not resolve
# to the main checkout's. It exits 1 when npm fails (the worktree then has no
# shared node_modules; the relink command is printed) or leaves node_modules
# missing, a symlink, or resolving to the main checkout's.
set -euo pipefail

# The main checkout (the common git dir's parent), also when run from inside a worktree.
common_dir="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --path-format=absolute --git-common-dir)"
MAIN_DIR="$(dirname "$common_dir")"
# Anchor worktrees to a fixed sibling dir regardless of where this is run from:
# `<main checkout dir name>-worktrees` beside the main checkout.
WT_ROOT="$(cd "$MAIN_DIR/.." && pwd)/$(basename "$MAIN_DIR")-worktrees"

port_for() {
  # Deterministic port in [3800, 3949] derived from the name.
  local h
  h="$(printf '%s' "$1" | cksum | cut -d' ' -f1)"
  echo "$(( 3800 + (h % 150) ))"
}

# A directory's physical path (symlinks resolved), or nothing; nothing for an
# empty path too (a bare `cd ""` stays put, which would answer the caller's cwd).
real_dir() { [[ -n "$1" ]] || return 0; (CDPATH='' cd -- "$1" 2>/dev/null && pwd -P) || true; }

# Whether the dir at $1 resolves to the main checkout's node_modules: its
# realpath, or the main checkout's realpath + /node_modules. Read at call time,
# so a link that only resolves once npm has run still counts.
is_main_node_modules() {
  local r main_nm
  r="$(real_dir "$1")"
  [[ -n "$r" ]] || return 1
  [[ "$r" == "$(real_dir "$MAIN_DIR")/node_modules" ]] && return 0
  main_nm="$(real_dir "$MAIN_DIR/node_modules")"
  [[ -n "$main_nm" && "$r" == "$main_nm" ]] && return 0
  return 1
}

own_deps_refuse() {
  echo "wt.sh own-deps: refused: $*" >&2
  exit 1
}

# own-deps <name>: see the header.
own_deps() {
  local name="$1" dir dir_real main_real common_real wt_common top nm
  case "$name" in
    "") echo "usage: wt.sh own-deps <name>" >&2; exit 1 ;;
    -* | */* | *..* | .) own_deps_refuse "\"$name\" is not a worktree name (no slash, \"..\" or leading \"-\"). Nothing changed." ;;
  esac
  dir="$WT_ROOT/$name"
  [[ -d "$dir" ]] || own_deps_refuse "$dir does not exist or is not a directory (scripts/wt.sh list names the worktrees). Nothing changed."
  dir_real="$(real_dir "$dir")"
  main_real="$(real_dir "$MAIN_DIR")"
  [[ -n "$dir_real" && -n "$main_real" ]] || own_deps_refuse "cannot resolve $dir or $MAIN_DIR. Nothing changed."
  [[ "$dir_real" != "$main_real" ]] || own_deps_refuse "$dir is the main checkout ($main_real), whose node_modules is the live install. Nothing changed."
  # A linked worktree of THIS repo, at its top level (no inherited GIT_DIR).
  common_real="$(real_dir "$common_dir")"
  wt_common="$(real_dir "$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR git -C "$dir_real" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)")"
  top="$(real_dir "$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR git -C "$dir_real" rev-parse --show-toplevel 2>/dev/null || true)")"
  [[ -n "$wt_common" && "$wt_common" == "$common_real" && "$top" == "$dir_real" ]] \
    || own_deps_refuse "$dir is not a worktree of $MAIN_DIR (git there names common dir \"$wt_common\", top level \"$top\"). Nothing changed."
  # npm ci installs into the nearest dir up from its cwd holding a package.json
  # (or node_modules): without one here, that is some parent's.
  [[ -f "$dir_real/package.json" ]] || own_deps_refuse "$dir_real has no package.json, so npm ci there would install into a parent dir's node_modules. Nothing changed."
  command -v npm >/dev/null 2>&1 || own_deps_refuse "no npm on PATH. Nothing changed."

  nm="$dir_real/node_modules"
  if [[ -L "$nm" ]]; then
    echo "own-deps: removing the link $nm -> $(readlink "$nm") (the link only)"
    rm -- "$nm"
  fi
  [[ ! -L "$nm" ]] || own_deps_refuse "$nm is still a symlink; npm ci not run."
  if [[ -e "$nm" ]] && is_main_node_modules "$nm"; then
    own_deps_refuse "$nm resolves to the main checkout's node_modules ($(real_dir "$nm")); npm ci not run."
  fi

  echo "own-deps: npm ci in $dir_real ($(command -v npm))"
  local status=0
  (CDPATH='' cd -- "$dir_real" && npm ci) || status=$?
  if [[ "$status" -ne 0 ]]; then
    echo "wt.sh own-deps: npm ci failed (exit $status) in $dir_real. The worktree now has no shared node_modules." >&2
    if [[ -e "$nm" && ! -L "$nm" ]]; then
      echo "  What npm left in $nm is the worktree's own. To share the main checkout's install again: rm -rf '$nm' && ln -s '$MAIN_DIR/node_modules' '$nm'" >&2
    else
      echo "  To share the main checkout's install again: ln -sfn '$MAIN_DIR/node_modules' '$nm'" >&2
    fi
    exit 1
  fi
  [[ ! -L "$nm" ]] || own_deps_refuse "after npm ci, $nm is a symlink (to $(readlink "$nm")), not the worktree's own install."
  [[ -d "$nm" ]] || own_deps_refuse "after npm ci, $nm is missing (or not a directory). To share the main checkout's install again: ln -sfn '$MAIN_DIR/node_modules' '$nm'"
  if is_main_node_modules "$nm"; then
    own_deps_refuse "after npm ci, $nm resolves to the main checkout's node_modules ($(real_dir "$nm")), not the worktree's own install."
  fi
  echo "own-deps: $dir_real now has its own node_modules ($(real_dir "$nm")); scripts/wt.sh rm $name removes it with the worktree."
}

cmd="${1:-}"
name="${2:-}"

case "$cmd" in
  new)
    [[ -n "$name" ]] || { echo "usage: wt.sh new <name>" >&2; exit 1; }
    local_dir="$WT_ROOT/$name"
    branch="wt/$name"
    mkdir -p "$WT_ROOT"
    git -C "$MAIN_DIR" worktree add -b "$branch" "$local_dir"
    # Share heavy/secret bits rather than copying.
    [[ -e "$MAIN_DIR/node_modules" ]] && ln -sfn "$MAIN_DIR/node_modules" "$local_dir/node_modules"
    [[ -e "$MAIN_DIR/.env.local" ]] && ln -sfn "$MAIN_DIR/.env.local" "$local_dir/.env.local"
    port="$(port_for "$name")"
    echo
    echo "worktree : $local_dir"
    echo "branch   : $branch"
    echo "dev port : $port"
    echo "start    : (cd '$local_dir' && PORT=$port scripts/dev.sh)"
    ;;
  list|ls)
    git -C "$MAIN_DIR" worktree list
    ;;
  rm|remove)
    [[ -n "$name" ]] || { echo "usage: wt.sh rm <name>" >&2; exit 1; }
    git -C "$MAIN_DIR" worktree remove "$WT_ROOT/$name" --force
    git -C "$MAIN_DIR" branch -D "wt/$name" 2>/dev/null || true
    echo "removed worktree + branch wt/$name"
    ;;
  port)
    [[ -n "$name" ]] || { echo "usage: wt.sh port <name>" >&2; exit 1; }
    port_for "$name"
    ;;
  own-deps)
    [[ $# -le 2 ]] || { echo "usage: wt.sh own-deps <name>" >&2; exit 1; }
    own_deps "$name"
    ;;
  *)
    echo "usage: wt.sh {new|list|rm|port|own-deps} [name]" >&2
    exit 1
    ;;
esac
