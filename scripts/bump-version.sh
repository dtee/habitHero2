#!/usr/bin/env bash
# Habit Hero — version increment + release helper.
#
# Bumps the version in every package.json (root, server, web) so the
# GHCR image tag stays consistent with the manifests, then creates the
# matching git tag. GitHub Actions (docker-build-push.yml) picks the tag
# up from the release/push and publishes ghcr.io/<owner>/habit-hero:<tag>.
#
# Usage:
#   scripts/bump-version.sh patch    # 1.0.0 -> 1.0.1
#   scripts/bump-version.sh minor    # 1.0.0 -> 1.1.0
#   scripts/bump-version.sh major    # 1.0.0 -> 2.0.0
#   scripts/bump-version.sh 1.2.3    # set explicitly
#
# Flags:
#   --no-tag   bump manifests only; do not create the git tag
#   --push     after tagging, push the tag to origin (requires a remote)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

MANIFESTS=("package.json" "server/package.json" "web/package.json")

bump() {
  local current="$1" new="$2"
  for f in "${MANIFESTS[@]}"; do
    # Replace the top-level "version" line in each manifest.
    sed -i.bak -E "s/(\"version\"\s*:\s*\")([0-9]+)\.([0-9]+)\.([0-9]+)(\")/\1${new//./.}\5/" "$f"
    rm -f "$f.bak"
  done
}

current_version() {
  jq -r '.version' package.json
}

case "${1:-}" in
  patch|minor|major)
    cur="$(current_version)"
    IFS='.' read -r MAJOR MINOR PATCH <<< "$cur"
    case "$1" in
      patch) NEW="$MAJOR.$MINOR.$((PATCH + 1))" ;;
      minor) NEW="$MAJOR.$((MINOR + 1)).0" ;;
      major) NEW="$((MAJOR + 1)).0.0" ;;
    esac
    ;;
  "" ) echo "usage: $0 <patch|minor|major|x.y.z> [--no-tag] [--push]"; exit 1 ;;
  *[0-9]*.[0-9]*.[0-9]*) NEW="$1" ;;
  *) echo "unknown bump type: $1"; exit 1 ;;
esac

OLD="$(current_version)"
bump "$OLD" "$NEW"
echo "Bumped version $OLD -> $NEW"

# Verify the bump actually applied to all manifests
for f in "${MANIFESTS[@]}"; do
  v="$(jq -r '.version' "$f")"
  [ "$v" = "$NEW" ] || { echo "ERROR: $f still says $v"; exit 1; }
done
echo "All manifests now at $NEW"

# git tag + optional push
DO_TAG=1; DO_PUSH=0
for arg in "$@"; do
  [ "$arg" = "--no-tag" ] && DO_TAG=0
  [ "$arg" = "--push" ] && DO_PUSH=1
done

if [ "$DO_TAG" = "1" ]; then
  if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "Not a git repository — skipping tag. Run inside a git checkout to tag."
  else
    git add "${MANIFESTS[@]}"
    git commit -m "chore: release v$NEW" -m "Version bump for GHCR image tag." || { echo "commit failed"; exit 1; }
    git tag "v$NEW"
    echo "Created git tag v$NEW"
    if [ "$DO_PUSH" = "1" ]; then
      git push origin "v$NEW" && echo "Pushed tag v$NEW" || { echo "tag push failed"; exit 1; }
    else
      echo "Tag created locally. Push with: git push origin v$NEW"
    fi
  fi
fi
echo "Done. Image will publish as ghcr.io/<owner>/habit-hero:v$NEW"
