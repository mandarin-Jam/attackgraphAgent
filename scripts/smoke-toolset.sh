#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
image="${1:-${ATTACKGRAPH_TOOLSET_IMAGE:-attackgraph-toolset:dev}}"

if ! docker image inspect "$image" >/dev/null 2>&1; then
  echo "image $image not found; run pnpm build:toolset first" >&2
  exit 1
fi

echo "== catalog and CLI checks (network disabled) =="
docker run --rm --network none "$image" sh -c '
  set -eu
  test -r /opt/attackgraph/tools.json
  jq -e ".version == 1 and (.tools | type == \"array\") and (.tools | length > 0)" \
    /opt/attackgraph/tools.json >/dev/null
  for cli in nmap ffuf nuclei curl jq nc dig sqlmap python3 wget openssl; do
    command -v "$cli" >/dev/null
  done
'

echo "== default startup =="
docker run --rm "$image" sleep 1

echo "== image metadata =="
docker image inspect "$image" \
  --format 'user={{.Config.User}} entrypoint={{json .Config.Entrypoint}} workdir={{.Config.WorkingDir}}'

echo "toolset smoke passed: $image"
