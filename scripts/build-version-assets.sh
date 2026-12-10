#!/usr/bin/env bash
set -euo pipefail

tag="$1"
output="$2"
root="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
cd "$root"
PR_PREVIEW_ADMIN_CLIENT_ID='' PRBEACON_BUILD_SHA="$GITHUB_SHA" PRBEACON_BUILD_TAG="$tag" \
  sh scripts/package-server.sh "$output/prbeacon-server.tar.gz"
docker build -t "prbeacon-publisher:$tag" .
docker save "prbeacon-publisher:$tag" | gzip > "$output/prbeacon-publisher-linux-amd64.tar.gz"
