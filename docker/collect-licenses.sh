#!/bin/sh
# Run in the Go module with the same target settings as the release build.
set -eu

dest=$1
mkdir -p "$dest"
goroot=$(go env GOROOT)
if [ -f "$goroot/LICENSE" ]; then
  cp "$goroot/LICENSE" "$dest/Go.txt"
else
  # Homebrew installs the license one level above libexec.
  cp "$goroot/../LICENSE" "$dest/Go.txt"
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
go list -tags go_json -deps -f '{{with .Module}}{{if not .Main}}{{.Path}} {{.Version}} {{.Dir}}{{end}}{{end}}' . > "$tmp/deps"
sort -u "$tmp/deps" > "$tmp/modules"
while read -r module version dir; do
  [ -n "$module" ] || continue
  target="$dest/$module@$version"
  mkdir -p "$target"
  for file in "$dir"/LICENSE* "$dir"/LICENCE* "$dir"/NOTICE* "$dir"/COPYING*; do
    if [ -f "$file" ]; then
      cp "$file" "$target/"
    fi
  done
  if [ -z "$(ls -A "$target")" ]; then
    echo "Missing third-party license for $module@$version" >&2
    exit 1
  fi
done < "$tmp/modules"
