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
    --compressed --output "$body" --write-out '%{http_code} %{content_type}' "$origin$1") ||
    fail "Healthcheck could not fetch $origin$1"
  [ "${response%% *}" = 200 ] || fail "Healthcheck got HTTP ${response%% *} for $origin$1"
  content_type=${response#* }
  content_type=${content_type%%;*}
}

head_check() {
  response=$(curl --disable --silent --show-error --noproxy '*' --max-time 1.5 \
    --head --dump-header "$body" --output /dev/null \
    --write-out '%{http_code} %{content_type}' "$origin$1") ||
    fail "Healthcheck could not check $origin$1"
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

head_check "$entry"
case "$content_type" in
  application/javascript|text/javascript) ;;
  *) fail "Expected JavaScript at $entry, got $content_type" ;;
esac
content_length=$(tr -d '\r' < "$body" | awk '
  tolower($0) ~ /^content-length:[[:space:]]*[0-9]+[[:space:]]*$/ {
    sub(/^[^:]*:[[:space:]]*/, "")
    sub(/[[:space:]]*$/, "")
    print
    exit
  }
')
case "$content_length" in
  ''|*[!0-9]*) fail "Entry script at $entry did not report a valid Content-Length" ;;
esac
[ "$content_length" -gt 0 ] || fail "Entry script at $entry is empty"
