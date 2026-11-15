#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
image="${1:-${ATTACKGRAPH_TOOLSET_IMAGE:-attackgraph-toolset:dev}}"

if ! docker image inspect "$image" >/dev/null 2>&1; then
  echo "image $image not found; run pnpm build:toolset first" >&2
  exit 1
fi

echo "== in-container selftest (network disabled) =="
docker run --rm --network none --entrypoint node "$image" \
  /opt/attackgraph/agtools/selftest.mjs

echo "== default startup =="
docker run --rm "$image" sleep 1

echo "== image metadata =="
docker image inspect "$image" \
  --format 'user={{.Config.User}} entrypoint={{json .Config.Entrypoint}} workdir={{.Config.WorkingDir}}'

echo "toolset smoke passed: $image"
