#!/bin/sh
# One full run on a new stand: load/run.sh clean, or FAILURES=on load/run.sh failures.
# Leaves the stand up for a look; remove it with
#   docker compose -p exchange-load -f compose.yaml -f load/compose.yaml down -v
#   docker image rm exchange-service:load
set -eu
cd "$(dirname "$0")/.."
name=${1:?"name of the run"}
k6=grafana/k6:2.4.0
stand="docker compose -p exchange-load -f compose.yaml -f load/compose.yaml"
out=load/out
mkdir -p "$out"

if [ "${KEEP_STAND:-}" = "" ]; then
  $stand down -v
  $stand up --build --wait
  npx tsx load/seed.ts >"$out/$name.seed.txt" 2>&1 || { cat "$out/$name.seed.txt"; exit 1; }
  cat "$out/$name.seed.txt"
fi

# the script comes by stdin and the files leave by docker cp: no shared folders are needed
docker rm -f exchange-load-k6 >/dev/null 2>&1 || true
docker create -i --name exchange-load-k6 --network exchange-load_link-net \
  -e NAME="$name" -e SECONDS="${SECONDS_OF_LOAD:-600}" -e FAILURES="${FAILURES:-off}" \
  $k6 run --quiet --no-color --log-format raw --console-output "/tmp/$name.jsonl" - >/dev/null
(
  while sleep 10; do
    docker stats --no-stream --format '{{.Name}} {{.CPUPerc}} {{.MemUsage}}' \
      $(docker ps -q --filter name=exchange-load-) | sed "s/^/$(date +%T) /"
  done
) >"$out/$name.stats.txt" 2>/dev/null &
sampler=$!
trap 'kill $sampler 2>/dev/null || true' EXIT

# 99 means that a threshold was missed; the check is worth doing all the same
code=0
docker start -ai exchange-load-k6 <load/k6.js >"$out/$name.k6.txt" 2>&1 || code=$?
kill $sampler 2>/dev/null || true
wait $sampler 2>/dev/null || true
docker cp -q "exchange-load-k6:/tmp/$name.jsonl" "$out/$name.jsonl"
docker cp -q "exchange-load-k6:/tmp/$name.json" "$out/$name.json"
docker rm exchange-load-k6 >/dev/null
echo "k6: code $code"
docker exec exchange-load-app-db-1 psql -U app_owner -d app -c "
  SELECT calls, round(total_exec_time) AS total_ms, round(mean_exec_time::numeric, 2) AS mean_ms,
         round(max_exec_time::numeric, 1) AS max_ms, left(regexp_replace(query, '\s+', ' ', 'g'), 120) AS query
  FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 20" >"$out/$name.sql.txt"
npx tsx load/check.ts "$out/$name" >"$out/$name.check.txt" 2>&1 || code=$?
cat "$out/$name.check.txt"
exit $code
