#!/usr/bin/env bash
# Prints `IMAGE_NODE=<version>`, the exact Node the checkout's scripts/build-server-image.mjs
# requires, which the image records. Deploy runs main's copy on the commit it releases, an older
# one included, and server-image.yml runs it on its own commit, so a change to that line Deploy
# couldn't read fails CI before it merges. Bash only: both run it before Node is set up.
set -euo pipefail
node=$(sed -nE 's/^if \(process\.version !== "v([0-9]+\.[0-9]+\.[0-9]+)"\) \{$/\1/p' scripts/build-server-image.mjs)
[[ "$node" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
  echo "scripts/build-server-image.mjs names no one exact Node." >&2
  exit 1
}
echo "IMAGE_NODE=$node"
