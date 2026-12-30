#!/usr/bin/env bash
set -euo pipefail

VERSION=$(node -p "require('./scripts/release-version.cjs').nextAlphaVersion(require('./package.json').version)")
TAG="alpha-v.$VERSION"
REF="refs/tags/$TAG"

# Re-run all jobs starts at the original branch commit. Only reuse
# a tag with that parent and the exact version bump we would make.
if [ "$GITHUB_RUN_ATTEMPT" -gt 1 ] && git ls-remote --exit-code origin "$REF" >/dev/null; then
  git fetch --no-tags origin "$REF:$REF"
  PARENT=$(git rev-parse "$REF^")
  SKIPPED=$(git log -1 --format='%(trailers:key=Skip-Alpha-Tests,valueonly)' "$REF")
  if [ "$PARENT" != "$GITHUB_SHA" ] || [ "${SKIPPED:-false}" != "$SKIP_TESTS" ]; then
    echo "::error::$TAG already exists with a different parent or test choice"
    exit 1
  fi
  node scripts/sync-version.js --bump --alpha
  git diff --exit-code "$REF" --
else
  git config user.name "github-actions[bot]"
  git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
  # The CLI runs the build. Leave dependency install scripts to the read-only jobs.
  npm ci --ignore-scripts
  args=(--yes)
  if [ "$SKIP_TESTS" = true ]; then args+=(--skip-tests); fi
  npm run release:alpha -- "${args[@]}"
fi

SHA=$(git rev-parse "$REF^{commit}")
echo "tag=$TAG" >> "$GITHUB_OUTPUT"
echo "sha=$SHA" >> "$GITHUB_OUTPUT"
