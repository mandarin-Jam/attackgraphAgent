#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
image="${1:-${ATTACKGRAPH_TOOLSET_IMAGE:-attackgraph-toolset:dev}}"
base="${ATTACKGRAPH_TOOLSET_BASE_IMAGE:-ghcr.io/usestrix/strix-sandbox:1.3.0}"
templates_version="${NUCLEI_TEMPLATES_VERSION:-v10.5.2}"

docker info >/dev/null

if ! docker image inspect "$base" >/dev/null 2>&1; then
  echo "base image $base not found locally; pulling"
  docker pull "$base"
fi

args=(
  build
  -f "$root/docker/toolset/Dockerfile"
  -t "$image"
  --build-arg "BASE_IMAGE=$base"
  --build-arg "NUCLEI_TEMPLATES_VERSION=$templates_version"
)

# Forward proxy settings for the template download when they are usable from
# inside the build container. Loopback proxies point at the host and would only
# break the build.
for key in HTTP_PROXY HTTPS_PROXY http_proxy https_proxy; do
  value="${!key:-}"
  [ -n "$value" ] || continue
  case "$value" in
    *127.0.0.1*|*localhost*|*"[::1]"*)
      echo "skipping $key=$value (loopback proxy is not reachable in the build container)"
      ;;
    *)
      args+=(--build-arg "$key=$value")
      ;;
  esac
done
for key in NO_PROXY no_proxy; do
  value="${!key:-}"
  [ -n "$value" ] && args+=(--build-arg "$key=$value")
done

docker "${args[@]}" "$root/docker/toolset"

docker image inspect "$image" \
  --format 'built {{index .RepoTags 0}} user={{.Config.User}} entrypoint={{json .Config.Entrypoint}} size={{.Size}} bytes'
