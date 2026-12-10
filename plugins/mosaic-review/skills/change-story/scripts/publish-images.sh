#!/usr/bin/env bash
# Publishes images for a pull request comment: commits them under <pr>/ on an orphan branch of the
# current repository (default `change-story-assets`) and pushes that branch, then prints one URL per
# image that GitHub renders in comments.
#
# It uses git plumbing only: the working tree, the index and the checked-out branch are never touched,
# so it is safe to run in the middle of someone's work.
#
# Usage: publish-images.sh [--remote origin] [--branch change-story-assets] <pr-number> <image>...
# Output: lines "<file name><TAB><url>". Exit 1 if the push is refused (no URLs are printed then).
set -euo pipefail

remote=origin
branch=change-story-assets
while [[ $# -gt 0 ]]; do
  case "$1" in
    --remote) remote="$2"; shift 2 ;;
    --branch) branch="$2"; shift 2 ;;
    *) break ;;
  esac
done
[[ $# -ge 2 ]] || { echo "usage: $0 [--remote R] [--branch B] <pr-number> <image>..." >&2; exit 2; }
pr="$1"; shift
[[ "$pr" =~ ^[0-9]+$ ]] || { echo "the PR number must be a number, got: $pr" >&2; exit 2; }

url="$(git remote get-url "$remote")"
# owner/repo from https://github.com/o/r(.git) or git@github.com:o/r(.git)
slug="$(printf '%s\n' "$url" | sed -E 's#^(https?://[^/]+/|git@[^:]+:|ssh://git@[^/]+/)##; s#\.git$##')"
case "$url" in
  *github.com*) ;;
  *) echo "not a GitHub remote: $url" >&2; exit 1 ;;
esac

tmp="$(mktemp -d)"
temp_ref="refs/change-story/$branch"
# Always clean up, also when the push is refused: the temporary index and the temporary ref.
trap 'rm -rf "$tmp"; git update-ref -d "$temp_ref" 2>/dev/null || true' EXIT
export GIT_INDEX_FILE="$tmp/index"

parent=""
if git ls-remote --exit-code --heads "$remote" "$branch" >/dev/null 2>&1; then
  # Forced (+): the remote branch may have been deleted and recreated since a previous run.
  git fetch --quiet "$remote" "+refs/heads/$branch:$temp_ref"
  parent="$(git rev-parse "$temp_ref")"
  git read-tree "$parent"
else
  git read-tree --empty
fi

names=()
for file in "$@"; do
  name="$(basename "$file")"
  blob="$(git hash-object -w -- "$file")"
  git update-index --add --cacheinfo "100644,$blob,$pr/$name"
  names+=("$name")
done

tree="$(git write-tree)"
message="Change story images for #$pr"
if [[ -n "$parent" ]]; then
  commit="$(git commit-tree "$tree" -p "$parent" -m "$message")"
else
  commit="$(git commit-tree "$tree" -m "$message")"
fi
git push --quiet "$remote" "$commit:refs/heads/$branch"

for name in "${names[@]}"; do
  encoded="$(printf '%s' "$name" | sed 's/ /%20/g')"
  printf '%s\thttps://github.com/%s/blob/%s/%s/%s?raw=true\n' "$name" "$slug" "$branch" "$pr" "$encoded"
done
