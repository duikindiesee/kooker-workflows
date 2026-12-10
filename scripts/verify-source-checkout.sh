#!/usr/bin/env bash
# scripts/verify-source-checkout.sh
# Fails closed unless the checked-out repository HEAD exactly matches EXPECTED_SOURCE_SHA
# and the working tree is clean before building an immutable release artifact.
set -euo pipefail

EXPECTED_SHA="${EXPECTED_SOURCE_SHA:-${1:-}}"
if [[ ! "$EXPECTED_SHA" =~ ^[a-f0-9]{40}$ ]]; then
  echo "::error::EXPECTED_SOURCE_SHA must be a 40-character lowercase hex SHA, got '${EXPECTED_SHA}'." >&2
  exit 1
fi

ACTUAL_SHA="$(git rev-parse HEAD)"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "::error::Checked-out HEAD '${ACTUAL_SHA}' does not match declared source_sha '${EXPECTED_SHA}'." >&2
  exit 1
fi

if [ -n "$(git status --porcelain=v1 --untracked-files=all)" ]; then
  echo "::error::Source checkout working tree is dirty before build; refusing release build." >&2
  exit 1
fi

echo "Verified immutable source checkout HEAD=${ACTUAL_SHA}"