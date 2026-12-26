#!/usr/bin/env bash
set -euo pipefail

tag=${1:?expected a release tag}
awk -v version="[${tag#v}]" '
  /^## / {
    if (found) exit
    found = ($2 == version)
    next
  }
  found {
    print
    if ($0 ~ /[^[:space:]]/) content = 1
  }
  END {
    if (!content) {
      print "Missing changelog entry for " version > "/dev/stderr"
      exit 1
    }
  }
' CHANGELOG.md
