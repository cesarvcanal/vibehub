#!/bin/sh
set -eu
base_ref="${1:?usage: verify-changed.sh <base ref, e.g. origin/main>}"
export VIBEHUB_BASE_REF="$base_ref"
base=$(git merge-base HEAD "$base_ref")
npm run -s lint:changed
if ! git diff --quiet "$base" -- back; then (cd back && npx tsc --noEmit); fi
if ! git diff --quiet "$base" -- front; then (cd front && npx tsc -b); fi
npm run -s test:changed
