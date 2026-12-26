#!/usr/bin/env bash
# Verify that a built Z Reader image can start, serve traffic, and retain both
# persistent volumes when its container is replaced. Usage:
#   bash docker/smoke-test.sh [image]
set -Eeuo pipefail

image="${1:-z-reader:ci}"
run_id="${Z_READER_SMOKE_RUN_ID:-$(date +%s)-$$}"
container_name="z-reader-smoke-${run_id}"
data_volume="z-reader-smoke-data-${run_id}"
uploads_volume="z-reader-smoke-uploads-${run_id}"
marker_file=".z-reader-smoke-marker"

cleanup() {
  docker rm --force "${container_name}" >/dev/null 2>&1 || true
  docker volume rm --force "${data_volume}" "${uploads_volume}" >/dev/null 2>&1 || true
}

show_logs_and_fail() {
  echo "Z Reader container did not become healthy:" >&2
  docker inspect --format '{{json .State.Health}}' "${container_name}" >&2 || true
  docker logs "${container_name}" >&2 || true
  return 1
}

wait_for_healthy() {
  local status
  for _ in $(seq 1 30); do
    status="$(docker inspect --format '{{.State.Health.Status}}' "${container_name}")"
    case "${status}" in
      healthy)
        return 0
        ;;
      unhealthy)
        show_logs_and_fail
        return 1
        ;;
    esac
    sleep 2
  done
  show_logs_and_fail
}

assert_serving() {
  docker exec "${container_name}" /app/healthcheck.sh
  docker exec "${container_name}" sh -ec '
    origin="http://127.0.0.1:${APP_PORT:-8080}"
    grep -qx z-reader /proc/1/comm
    test -s /app/licenses/LICENSE-PDFium.txt
    test -s /app/frontend/third-party-licenses.txt
    for font in Crimson-Text LXGW-WenKai-TC Noto-Serif-SC; do
      test -s "/app/frontend/fonts/LICENSE-$font.txt"
    done
    for executable in node caddy; do
      if command -v "$executable" >/dev/null; then
        printf "%s is present in the production container\n" "$executable" >&2
        exit 1
      fi
    done

    request() {
      curl --disable --silent --show-error --noproxy "*" --max-time 5 "$@"
    }

    assert_status() {
      status=$(request --output /dev/null --write-out "%{http_code}" "$origin$2")
      if [ "$status" != "$1" ]; then
        printf "Expected HTTP %s from %s, got %s\n" "$1" "$2" "$status" >&2
        exit 1
      fi
    }

    for route in / /login /shelf /read/smoke-book; do
      html=$(request --fail "$origin$route")
      printf "%s" "$html" | grep -q "<title>Z Reader</title>"
    done
    assert_status "$2" /api/auth/verify
    for route in /healthz /readyz /manifest.json /sw.js; do
      assert_status 200 "$route"
    done
    for route in /metrics /debug/pprof/; do
      assert_status "$1" "$route"
    done
    for route in /api/missing /assets/missing.js; do
      assert_status 404 "$route"
    done
  ' sh "$1" "$2"
}

start_container() {
  docker run --detach \
    --name "${container_name}" \
    --health-interval 3s \
    --health-retries 10 \
    --health-start-period 5s \
    --volume "${data_volume}:/app/data" \
    --volume "${uploads_volume}:/app/uploads" \
    "$@" "${image}" >/dev/null
}

trap cleanup EXIT

docker image inspect "${image}" >/dev/null
docker volume create "${data_volume}" >/dev/null
docker volume create "${uploads_volume}" >/dev/null

start_container
wait_for_healthy
assert_serving 404 200

# A published backup must survive replacement and pass the built-in verification.
snapshot=$(docker exec -u zreader "${container_name}" sh -ec '
  for i in $(seq 1 20); do
    for manifest in /app/data/backups/backup-*/manifest.json; do
      if [ -f "$manifest" ]; then
        echo "${manifest%/*}"
        exit 0
      fi
    done
    sleep 1
  done
  exit 1
') || show_logs_and_fail
docker exec -u zreader "${container_name}" sh -ec '
  mkdir /tmp/replica
  touch /tmp/replica/.z-reader-replica
  /app/z-reader backup-sync --from /app/data/backups --to /tmp/replica
'

docker exec "${container_name}" sh -c \
  "printf '%s\\n' retained > /app/data/${marker_file}"
docker exec "${container_name}" sh -c \
  "printf '%s\\n' retained > /app/uploads/${marker_file}"

docker rm --force "${container_name}" >/dev/null
start_container --env-file .env.example --env ACCESS_PASSWORD="${run_id}" \
  --env METRICS_ENABLED=true --env PPROF_ENABLED=true
wait_for_healthy
assert_serving 200 401
docker exec -u zreader "${container_name}" test -s "${snapshot}/manifest.json"

docker exec "${container_name}" grep -qx retained "/app/data/${marker_file}"
docker exec "${container_name}" grep -qx retained "/app/uploads/${marker_file}"

echo "Container smoke test passed for ${image}."
