#!/bin/sh
# Updates your own copy of OSapi. Run it inside that copy, then push:
#   curl -fsSL https://raw.githubusercontent.com/Chupp-Development-Works/OSapi-api-gateway/main/install/update.sh | sh
# It merges with Git, so your routes, page, Worker name and database stay as they are.
set -eu

REPO=https://github.com/Chupp-Development-Works/OSapi-api-gateway

fail() { echo "OSapi: $1" >&2; exit 1; }

# Wrapped in a function so a download that is cut off cannot run half a script.
main() {
  command -v git >/dev/null 2>&1 || fail "git is missing. Install it and run this again."
  cd "$(git rev-parse --show-toplevel 2>/dev/null || echo .)"
  [ -f gateway.config.ts ] && [ -d .git ] || fail "run this inside your copy of OSapi"
  git diff --quiet HEAD || fail "you have changes that are not committed. Commit them first."

  echo "Looking for updates..."
  git fetch -q "$REPO" main || fail "could not reach GitHub"
  new=$(git rev-parse FETCH_HEAD)
  if git merge-base --is-ancestor "$new" HEAD; then
    echo "You already have the newest version."
    return
  fi

  if ! git merge-base HEAD "$new" >/dev/null; then
    # The deploy button copies the files without their history, so Git can't tell your
    # changes from ours. Find the version your copy started from and connect the two.
    first=$(git rev-list --max-parents=0 HEAD | tail -n 1)
    best= fewest=
    for commit in $(git rev-list "$new"); do
      count=$(git diff --name-only "$first" "$commit" | wc -l)
      if [ -z "$fewest" ] || [ "$count" -lt "$fewest" ]; then best=$commit fewest=$count; fi
    done
    git merge -q -s ours --allow-unrelated-histories -m "Connect this copy to OSapi" "$best"
  fi

  if ! git merge -q --no-edit -m "Update OSapi" "$new" >/dev/null 2>&1; then
    # These hold nothing of yours except the package's name, which isn't used.
    for file in package.json package-lock.json; do
      if git ls-files -u -- "$file" | grep -q .; then
        git checkout -q --theirs -- "$file"
        git add -- "$file"
      fi
    done
    left=$(git diff --name-only --diff-filter=U)
    [ -z "$left" ] || fail "both you and OSapi changed these files:
$left
Open each one, keep the parts you want, then run: git add -A && git commit
To go back instead, run: git merge --abort"
    git commit -q --no-edit
  fi

  echo "Updated to version $(sed -n 's/^  "version": "\(.*\)",$/\1/p' package.json). To deploy it, run: git push"
}

main
