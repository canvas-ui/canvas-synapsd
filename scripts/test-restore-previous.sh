#!/usr/bin/env bash
set -euo pipefail

# SynapsD ships from main without tags. Use the final commit before the
# current version bump, including any fixes made after the previous bump.
bump=$(git log --first-parent -1 --format=%H -G '^[[:space:]]*"version"[[:space:]]*:' -- package.json)
previous=$(git rev-parse --verify "${bump}^1")
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
mkdir "$root/previous"
git archive "$previous" | tar -x -C "$root/previous"
(cd "$root/previous" && ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install --prefer-offline --omit=dev --no-audit --no-fund)
node scripts/restore-checkpoint.mjs "$root" create
node scripts/restore-checkpoint.mjs "$root" restore
