#!/bin/sh
set -eu

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

origin="http://127.0.0.1:${APP_PORT:-8080}"
body=$(mktemp)
trap 'rm -f "$body"' EXIT

fetch() {
  response=$(curl --disable --silent --show-error --noproxy '*' --max-time 1.5 \
    --output "$body" --write-out '%{http_code} %{content_type}' "$origin$1") ||
    fail "Healthcheck could not fetch $origin$1"
  [ "${response%% *}" = 200 ] || fail "Healthcheck got HTTP ${response%% *} for $origin$1"
  content_type=${response#* }
  content_type=${content_type%%;*}
}

fetch /readyz
[ "$content_type" = application/json ] && grep -qE '"status"[[:space:]]*:[[:space:]]*"ready"' "$body" ||
  fail 'Readiness response did not report ready'

fetch /login
[ "$content_type" = text/html ] || fail 'Login response is not HTML'
entry=$(grep -oE '<script[[:space:]][^>]*>' "$body" |
  grep -E '[[:space:]]type="module"' |
  grep -oE '[[:space:]]src="/assets/[[:alnum:]._-]+\.js"' |
  head -n 1)
[ -n "$entry" ] || fail 'Login response does not reference a Vite entry script'
entry=${entry#*\"}
entry=${entry%\"}

fetch "$entry"
case "$content_type" in
  application/javascript|text/javascript) ;;
  *) fail "Expected JavaScript at $entry, got $content_type" ;;
esac
[ -s "$body" ] || fail "Entry script at $entry is empty"
