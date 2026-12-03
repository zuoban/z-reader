#!/bin/sh
set -eu

if [ "$(id -u)" -eq 0 ]; then
  for dir in /app/data /app/uploads; do
    mkdir -p "$dir"
    if [ "${REPAIR_VOLUME_OWNERSHIP:-false}" = true ] || [ "$(stat -c '%u:%g' "$dir")" != '1000:1000' ]; then
      find "$dir" \( ! -user zreader -o ! -group zreader \) -exec chown -h zreader:zreader {} +
    fi
  done
  exec su-exec zreader "$@"
fi

exec "$@"
