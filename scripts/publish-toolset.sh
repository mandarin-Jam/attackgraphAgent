#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
image="${1:-${ATTACKGRAPH_TOOLSET_IMAGE:-attackgraph/attackgraph-toolset:latest}}"

case "$image" in
  */*) ;;
  *)
    echo "镜像名必须包含 Docker Hub 命名空间: $image" >&2
    exit 1
    ;;
esac

if ! docker info >/dev/null 2>&1; then
  echo "Docker daemon 不可用" >&2
  exit 1
fi

"$root/scripts/build-toolset.sh" "$image"

echo "推送到 Docker Hub: $image"
docker push "$image"
echo "已发布: $image"
