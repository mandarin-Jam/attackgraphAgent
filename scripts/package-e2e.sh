#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
tgz="$(ls -t "$root"/packages/release/dist/attackgraph-*.tgz 2>/dev/null | head -1 || true)"
if [[ -z "$tgz" ]]; then
  echo "未找到发布包，请先执行 pnpm build:release" >&2
  exit 1
fi

prefix="$(mktemp -d)"
tar -tzf "$tgz" >"$prefix/tar-list.txt"
grep -qx 'package/web/index.html' "$prefix/tar-list.txt"
tar -tvzf "$tgz" >"$prefix/tar-verbose.txt"
grep 'package/dist/main.cjs' "$prefix/tar-verbose.txt" >"$prefix/main-entry.txt"
grep -q '^-rwx' "$prefix/main-entry.txt"

server_pid=""
cleanup() {
  if [[ -n "$server_pid" ]]; then
    kill -TERM "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  rm -rf "$prefix"
}
trap cleanup EXIT

npm install --global --prefix "$prefix" "$tgz" >/dev/null
"$prefix/bin/attackgraph" --help >/dev/null

log="$prefix/serve.log"
ATTACKGRAPH_CONFIG_DIR="$prefix/config" \
  "$prefix/bin/attackgraph" serve --no-open --port 0 \
  --runs-dir "$prefix/runs" \
  --config "$prefix/missing-config.yaml" \
  --db "$prefix/attackgraph.db" >"$log" 2>&1 &
server_pid=$!

url=""
for _ in $(seq 1 200); do
  url="$(sed -n 's/.*AttackGraph 已就绪: \(http[^ ]*\).*/\1/p' "$log" | head -1)"
  [[ -n "$url" ]] && break
  if ! kill -0 "$server_pid" 2>/dev/null; then
    cat "$log" >&2
    echo "serve 提前退出" >&2
    exit 1
  fi
  sleep 0.1
done
if [[ -z "$url" ]]; then
  cat "$log" >&2
  echo "等待 serve 就绪超时" >&2
  exit 1
fi

[[ -f "$prefix/config/skills/toolset/SKILL.md" ]]
curl -fsS "$url/" | grep -q 'id="root"'
asset="$(curl -fsS "$url/" | sed -n 's/.*src="\(\/assets\/[^"]*\.js\)".*/\1/p' | head -1)"
[[ -n "$asset" ]]
curl -fsS "$url$asset" >/dev/null

code="$(curl --path-as-is -s -o /dev/null -w '%{http_code}' "$url/../package.json")"
[[ "$code" == "404" ]]

code="$(curl -s -o /dev/null -w '%{http_code}' "$url/api/nope")"
[[ "$code" == "404" ]]
curl -s "$url/api/nope" | grep -q '"error"'

echo "package e2e passed: $tgz"
