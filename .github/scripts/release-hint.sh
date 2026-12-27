#!/usr/bin/env bash
# Print the README "Read this before updating to v<version>" block as a GitHub
# alert, so semantic-release puts it at the top of the release notes.
# Prints nothing when the README has no block for that version.
set -euo pipefail

version="${1:?usage: release-hint.sh <version> [readme]}"
readme="${2:-README.md}"

awk -v version="$version" '
  { sub(/[[:space:]]+$/, "") }
  found && /^#/ { exit }
  found { body[n++] = $0 }
  $0 == "### Read this before updating to v" version { found = 1 }
  END {
    while (n > 0 && body[n - 1] ~ /^[[:space:]]*$/) n--
    while (start < n && body[start] ~ /^[[:space:]]*$/) start++
    if (start >= n) exit
    print "> [!WARNING]"
    print "> **Read this before updating to v" version "**"
    print ">"
    for (i = start; i < n; i++) print (body[i] ~ /^[[:space:]]*$/ ? ">" : "> " body[i])
  }
' "$readme"
