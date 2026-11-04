#!/usr/bin/env bash
# The owner's release front end (phase 5 increment 5.11, docs/operations.md#releases).
#
#   scripts/release.sh prepare <version>
#       In a linked worktree (scripts/wt.sh new release-<version>), never the main
#       checkout: a clean tree; <version> an x.y.z above package.json's; a
#       non-empty CHANGELOG [Unreleased] (scripts/changelog.mjs has-unreleased);
#       upgrade notes against the last private v* tag (scripts/check-upgrade-notes.mjs;
#       the first tagged release's are written by hand); npm test green, the
#       tree still clean after it; and a successful private `ci (full)` run
#       (workflow_dispatch) of ci.yml on `git merge-base HEAD origin/main`. Then
#       it sets the version in package.json and package-lock.json (no npm),
#       moves [Unreleased] into [<version>] (changelog.mjs cut, then check) and
#       commits those three files alone as `release: v<version>`, which merges
#       like any increment.
#       gh reads its repo and auth from the caller's environment (GH_TOKEN, gh
#       auth); SCRIPTORIUM_RELEASE_REPO=<owner/name> passes -R.
#   scripts/release.sh --publish <version> [--from <ref>] [...]
#       scripts/release-publish.mjs with the same arguments: the public release
#       commit, tag and stable in $SCRIPTORIUM_PUBLIC_CLONE, never pushed.
#
# Exit 0 done; 1 refused (one line saying why); 2 usage; 3 only the full CI run
# is missing (starting it is an owner step: it starts the macOS jobs).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
usage() {
  echo "usage: scripts/release.sh prepare <version> | scripts/release.sh --publish <version> [--from <ref>]" >&2
  exit 2
}
refuse() {
  echo "release prepare: refused: $*" >&2
  exit 1
}

case "${1:-}" in
  --publish)
    shift
    exec node "$here/release-publish.mjs" "$@"
    ;;
  prepare) ;;
  *) usage ;;
esac
[[ $# -eq 2 ]] || usage
version="$2"
semver='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
[[ "$version" =~ $semver ]] || refuse "$version is not an x.y.z version"

# --- the checkout -------------------------------------------------------------
top="$(git rev-parse --show-toplevel 2>/dev/null)" || refuse "not inside a git checkout"
git_dir="$(git rev-parse --path-format=absolute --git-dir)"
common_dir="$(git rev-parse --path-format=absolute --git-common-dir)"
[[ "$git_dir" != "$common_dir" ]] \
  || refuse "this is the main checkout; run it in a linked worktree (scripts/wt.sh new release-$version)"
cd "$top"
[[ -z "$(git status --porcelain)" ]] || refuse "the worktree is not clean (git status --porcelain)"

# --- the version -----------------------------------------------------------------
# Each inline `node -e` script stays far below 914 bytes: some endpoint-security
# agents kill a node whose argv holds a longer element.
current="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync("package.json", "utf8")).version || ""))')" \
  || refuse "package.json is unreadable"
[[ "$current" =~ $semver ]] || refuse "package.json's version \"$current\" is not x.y.z"
# 0 when $1 > $2 (both x.y.z).
version_gt() {
  local -a a b
  IFS=. read -r -a a <<<"$1"
  IFS=. read -r -a b <<<"$2"
  local i
  for i in 0 1 2; do
    if ((10#${a[i]} > 10#${b[i]})); then return 0; fi
    if ((10#${a[i]} < 10#${b[i]})); then return 1; fi
  done
  return 1
}
version_gt "$version" "$current" || refuse "$version is not above package.json's version $current"

# --- the changelog and its upgrade notes ----------------------------------------
node "$here/changelog.mjs" has-unreleased \
  || refuse "CHANGELOG.md's [Unreleased] is empty or malformed (scripts/changelog.mjs has-unreleased)"
last_tag=""
while IFS= read -r tag; do
  if [[ "$tag" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
    last_tag="$tag"
    break
  fi
done < <(git tag -l 'v*' --sort=-v:refname)
if [[ -n "$last_tag" ]]; then
  node "$here/check-upgrade-notes.mjs" --repo "$top" --base "$last_tag" \
    || refuse "an upgrade note is missing from [Unreleased] (scripts/check-upgrade-notes.mjs --base $last_tag)"
  echo "upgrade notes: checked against $last_tag"
else
  echo "upgrade notes: no private v* tag yet, so the first tagged release's upgrade notes are written by hand"
fi

# --- the gates ---------------------------------------------------------------------
echo "running npm test"
npm test || refuse "npm test failed"
# The release commit holds the version and the changelog only, never what a
# gate left behind.
[[ -z "$(git status --porcelain)" ]] \
  || refuse "npm test left the worktree dirty (git status --porcelain); clean it up, then rerun scripts/release.sh prepare $version"
base="$(git merge-base HEAD origin/main)" || refuse "no merge base with origin/main (git fetch origin)"
gh_args=(run list --workflow ci.yml --commit "$base" --json "event,displayTitle,conclusion")
if [[ -n "${SCRIPTORIUM_RELEASE_REPO:-}" ]]; then gh_args+=(-R "$SCRIPTORIUM_RELEASE_REPO"); fi
runs="$(gh "${gh_args[@]}")" || refuse "gh run list failed (gh auth status; SCRIPTORIUM_RELEASE_REPO=<owner/name> picks the repo)"
# Exit 0: a successful ci (full) dispatch run; 1: none; 2: not gh's JSON list.
full_ci=0
printf '%s' "$runs" | node -e '
  let text = "";
  process.stdin.on("data", (chunk) => { text += chunk; });
  process.stdin.on("end", () => {
    let runs;
    try { runs = JSON.parse(text); } catch { process.exit(2); }
    if (!Array.isArray(runs)) process.exit(2);
    const ok = runs.some((run) => run && run.event === "workflow_dispatch" && run.displayTitle === "ci (full)" && run.conclusion === "success");
    process.exit(ok ? 0 : 1);
  });
' || full_ci=$?
if ((full_ci == 2)); then refuse "gh run list did not answer a JSON list"; fi
if ((full_ci != 0)); then
  echo "release prepare: no successful \"ci (full)\" workflow_dispatch run of ci.yml on $base (git merge-base HEAD origin/main)." >&2
  echo "Starting one is an OWNER step (it starts the macOS jobs, which runners never start):" >&2
  echo "  gh workflow run ci.yml -f profile=full --ref main" >&2
  echo "Once it passes on that commit, rerun scripts/release.sh prepare $version (merge origin/main here first if it moved)." >&2
  exit 3
fi
echo "ci (full): a successful run on $base"

# --- the release commit -------------------------------------------------------------
# shellcheck disable=SC2016 # JS template literals, not shell
RELEASE_VERSION="$version" node -e '
  const fs = require("fs");
  const version = process.env.RELEASE_VERSION;
  const rewrite = (file, set) => {
    if (!fs.existsSync(file)) return;
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    set(json);
    fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
  };
  rewrite("package.json", (json) => { json.version = version; });
  rewrite("package-lock.json", (json) => {
    json.version = version;
    if (json.packages && json.packages[""]) json.packages[""].version = version;
  });
' || refuse "could not set the version in package.json/package-lock.json (git checkout -- . undoes a partial write)"
node "$here/changelog.mjs" cut "$version" \
  || refuse "scripts/changelog.mjs cut $version failed (git checkout -- . undoes the version bump)"
node "$here/changelog.mjs" check \
  || refuse "CHANGELOG.md fails scripts/changelog.mjs check after the cut (git checkout -- . undoes the cut)"
git add -- CHANGELOG.md package.json
if [[ -e package-lock.json ]]; then git add -- package-lock.json; fi
git commit -q -m "release: v$version"
echo "committed release: v$version on $(git rev-parse --abbrev-ref HEAD) ($(git rev-parse --short HEAD)); merge it like any increment, then scripts/release.sh --publish $version"
