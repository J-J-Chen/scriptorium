#!/usr/bin/env bash
# Import a public PR or commit into a fresh private worktree (phase 5 increment
# 5.11, decision D18: public PRs, Dependabot's included, are never merged on
# GitHub; docs/operations.md#releases).
#
#   scripts/import-public.sh <pr-number>      gh pr diff <n> --patch | git am -3
#   scripts/import-public.sh --commit <sha>   a commit of $SCRIPTORIUM_PUBLIC_CLONE
#
# Run from the private checkout (or any of its worktrees): it makes the worktree
# with that checkout's scripts/wt.sh (import-pr-<n>, or import-<short sha>),
# applies the patch's commits there one by one, in order, with `git am -3`
# (authorship kept), and gives each the trailer `Imported-From:
# <public>#<n>@<sha>` (a PR) or `Imported-From: <public>@<sha>` (a commit),
# <sha> being that commit's OWN public sha (its patch's "From <sha> Mon Sep 17
# 00:00:00 2001" line). scripts/release-publish.mjs reads those trailers: a
# commit on public main past the last release counts as imported only when one
# names its own sha, and the #<n> gives its `gh pr close` lines. The branch then
# goes through the normal gate-and-merge flow. <public> is $SCRIPTORIUM_PUBLIC_REPO,
# else the owner/name of $SCRIPTORIUM_PUBLIC_CLONE's origin. gh reads its auth
# from the caller's environment.
#
# Exit 0 imported; 1 refused (the worktree exists, the patch does not apply:
# the worktree is then left for inspection); 2 usage.
set -euo pipefail

usage() {
  echo "usage: scripts/import-public.sh <pr-number> | scripts/import-public.sh --commit <sha>" >&2
  exit 2
}
refuse() {
  echo "import-public: refused: $*" >&2
  exit 1
}

# owner/name from an origin URL (scp-like, an ssh alias included, or a URL).
slug_from_url() {
  local url="${1%/}"
  url="${url%.git}"
  if [[ "$url" =~ ^[A-Za-z][A-Za-z0-9+.-]*://[^/]+/([^/]+)/([^/]+)$ ]]; then
    printf '%s/%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
  elif [[ "$url" =~ ^([^@/:]+@)?[^/:]+:([^/]+)/([^/]+)$ ]]; then
    printf '%s/%s\n' "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}"
  else
    return 1
  fi
}

mode="pr"
case "${1:-}" in
  --commit)
    [[ $# -eq 2 && -n "$2" ]] || usage
    mode="commit"
    target="$2"
    ;;
  '' | -*) usage ;;
  *)
    [[ $# -eq 1 && "$1" =~ ^[1-9][0-9]*$ ]] || usage
    target="$1"
    ;;
esac

clone="${SCRIPTORIUM_PUBLIC_CLONE:-}"
if [[ "$mode" == commit && -z "$clone" ]]; then
  refuse "--commit needs SCRIPTORIUM_PUBLIC_CLONE (the scratch clone of the public repo the commit is in)"
fi
public="${SCRIPTORIUM_PUBLIC_REPO:-}"
if [[ -z "$public" && -n "$clone" ]]; then
  public="$(slug_from_url "$(git -C "$clone" remote get-url origin 2>/dev/null || true)" || true)"
fi
[[ -n "$public" ]] || refuse "no public repo: set SCRIPTORIUM_PUBLIC_REPO=<owner/name>, or SCRIPTORIUM_PUBLIC_CLONE to a clone whose origin is on GitHub"
[[ "$public" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || refuse "the public repo \"$public\" is not owner/name"

top="$(git rev-parse --show-toplevel 2>/dev/null)" || refuse "run it from the private checkout"
cd "$top"
[[ -x scripts/wt.sh ]] || refuse "$top has no scripts/wt.sh"

# The patch first, so a gh or git failure leaves no worktree behind.
work="$(mktemp -d "${TMPDIR:-/tmp}/import-public.XXXXXX")"
trap 'rm -rf "$work"' EXIT
patch="$work/patch.mbox"
if [[ "$mode" == pr ]]; then
  gh pr diff "$target" --repo "$public" --patch >"$patch" || refuse "gh pr diff $target --repo $public --patch failed"
  name="import-pr-$target"
  prefix="Imported-From: $public#$target"
else
  sha="$(git -C "$clone" rev-parse -q --verify "$target^{commit}")" || refuse "$target is not a commit in $clone"
  git -C "$clone" format-patch -1 --stdout "$sha" >"$patch" || refuse "git format-patch of $sha failed in $clone"
  name="import-$(git -C "$clone" rev-parse --short=12 "$sha")"
  prefix="Imported-From: $public"
fi
[[ -s "$patch" ]] || refuse "the patch is empty"

# One message per commit, each opening with format-patch's "From <sha> Mon Sep
# 17 00:00:00 2001" line (gh pr diff --patch writes the same): split there, so
# each commit is applied on its own and its trailer names its own public sha.
from_re='^From ([0-9a-f]{40}) Mon Sep 17 00:00:00 2001$'
shas=()
while IFS= read -r line || [[ -n "$line" ]]; do
  if [[ "$line" =~ $from_re ]]; then
    shas+=("${BASH_REMATCH[1]}")
    exec 3>"$work/$(printf '%04d' "${#shas[@]}").patch"
  fi
  ((${#shas[@]} > 0)) || refuse "the patch does not open with a format-patch \"From <sha> Mon Sep 17 00:00:00 2001\" line"
  printf '%s\n' "$line" >&3
done <"$patch"
exec 3>&-
n="${#shas[@]}"
if [[ "$mode" == commit ]] && [[ "$n" -ne 1 || "${shas[0]}" != "$sha" ]]; then
  refuse "git format-patch of $sha did not answer that one commit"
fi

if git rev-parse -q --verify "refs/heads/wt/$name" >/dev/null; then
  refuse "branch wt/$name already exists (an earlier import; scripts/wt.sh rm $name to start over)"
fi
made="$(scripts/wt.sh new "$name")" || refuse "scripts/wt.sh new $name failed (does its worktree dir exist already?)"
wt=""
while IFS= read -r line; do
  if [[ "$line" == "worktree : "* ]]; then wt="${line#worktree : }"; fi
done <<<"$made"
[[ -n "$wt" && -d "$wt" ]] || refuse "scripts/wt.sh new $name printed no worktree path"
base="$(git -C "$wt" rev-parse HEAD)"

# In order: `git am -3` (authorship kept), then the trailer on that one commit
# (--no-edit runs no editor).
for ((i = 0; i < n; i += 1)); do
  git -C "$wt" am -3 -q "$work/$(printf '%04d' $((i + 1))).patch" \
    || refuse "the patch does not apply (commit $((i + 1))/$n, public ${shas[i]:0:12}); the worktree $wt is left for inspection (git -C $wt am --abort, then scripts/wt.sh rm $name)"
  git -C "$wt" commit -q --amend --allow-empty --no-edit --no-verify --trailer "$prefix@${shas[i]}" \
    || refuse "adding the Imported-From trailer to commit $((i + 1))/$n failed; the worktree $wt is left for inspection"
done
count="$(git -C "$wt" rev-list --count "$base..HEAD")"
((count == n)) || refuse "the patch's $n commit(s) made $count; the worktree $wt is left for inspection"

echo "imported $n commit(s) into $wt (branch wt/$name), each with its own public sha:"
for ((i = 0; i < n; i += 1)); do echo "  $prefix@${shas[i]}"; done
echo "next: review it, run the gate row of each area it touches, then merge wt/$name like any increment;"
echo "the next scripts/release.sh --publish lists it from that trailer."
