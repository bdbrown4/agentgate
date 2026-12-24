#!/usr/bin/env bash
# Run on a disposable Linux host with Docker. Both listeners stay on loopback.
set -euo pipefail
cd "$(dirname "$0")/.."
image=agentgate-connect:local-check
docker build -f connect/Dockerfile -t "$image" .
test "$(docker inspect -f '{{.Config.User}}' "$image")" = node
args=(--rm --read-only --cap-drop=ALL --security-opt=no-new-privileges)
config=(--mount "type=bind,src=$PWD/connect/examples,dst=/config,readonly")
docker run "${args[@]}" --network none "${config[@]}" "$image" connect /config/agentgate.json --validate
export AGENTGATE_BAKERY_TOKEN
AGENTGATE_BAKERY_TOKEN=$(openssl rand -hex 32)
node --experimental-strip-types connect/examples/bakery.ts 8001 &
service=$!
container=""
cleanup() {
  if [[ -n "$container" ]]; then docker stop -t 3 "$container" >/dev/null || true; fi
  kill "$service" 2>/dev/null || true
  wait "$service" 2>/dev/null || true
}
trap cleanup EXIT
curl --silent --show-error --retry 8 --retry-delay 1 --retry-connrefused http://127.0.0.1:8001/mcp >/dev/null
export AGENTGATE_READER_KEY
AGENTGATE_READER_KEY=$(openssl rand -hex 32)
container=$(docker run "${args[@]}" -d --network host "${config[@]}" \
  -e AGENTGATE_BAKERY_TOKEN -e AGENTGATE_READER_KEY "$image" connect /config/agentgate.json --host 127.0.0.1)
curl --silent --show-error --fail --retry 8 --retry-delay 1 --retry-connrefused http://127.0.0.1:3000/health >/dev/null
docker run "${args[@]}" --network host "$image" doctor http://127.0.0.1:3000 \
  --disable a2a,ucp --front-door --domain-root --expect-tools bakery__quote_cart --json |
  node -e '
    const report=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    require("node:assert/strict").deepEqual(report.tools.listed,["bakery__quote_cart"]);
    if (!report.ok || report.toolCalls !== 0) process.exit(1);
    console.log("PASS containerized Doctor", report.summary);
  '
curl --silent --show-error --fail http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"bakery__quote_cart","arguments":{"quantity":2,"sliced":true}}}' |
  node -e '
    const data=JSON.parse(require("node:fs").readFileSync(0,"utf8"));
    require("node:assert/strict").deepEqual(data.result.structuredContent,{totalCents:2000,currency:"USD",sliced:true});
    console.log("PASS containerized Connect bakery quote");
  '
