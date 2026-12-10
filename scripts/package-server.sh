#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  printf '%s\n' 'Usage: scripts/package-server.sh /path/to/prbeacon-server.tar.gz' >&2
  exit 2
fi

output="$1"
root="$(CDPATH='' cd "$(dirname "$0")/.." && pwd)"
npm --prefix "$root/bootstrap/admin-ui" ci --ignore-scripts --no-audit --no-fund
npm --prefix "$root/bootstrap/admin-ui" run build
set -- compose.yaml compose.release.yaml Caddyfile Caddyfile.routes Dockerfile .dockerignore requirements.txt \
  LICENSE NOTICE README.md .env.example owners.example.json docs/tencent-sandbox.md \
  preview/publish.py preview/catalog.py preview/oidc.py preview/protocol.py preview/storage.py preview/rate_limits.py preview/limits.json \
  bootstrap/bin/admin.mjs bootstrap/bin/admin-accounts.mjs bootstrap/bin/admin-access.mjs bootstrap/bin/admin-access-login.mjs bootstrap/bin/admin-login.mjs bootstrap/bin/admin-previews.mjs bootstrap/admin-ui/dist \
  bootstrap/bin/admin-metrics.mjs bootstrap/bin/admin-visits.mjs bootstrap/bin/cloudflare-domains.mjs \
  bootstrap/bin/admin-worker.mjs bootstrap/bin/rate-policy.mjs bootstrap/bin/config.mjs bootstrap/bin/owners.mjs \
  bootstrap/bin/admin-service.mjs bootstrap/bin/admin-setup.mjs bootstrap/bin/admin-cloudflare.mjs bootstrap/bin/releases.mjs bootstrap/bin/registry-preview.mjs bootstrap/bin/update-install.mjs \
  bootstrap/bin/deployment.mjs bootstrap/bin/managed-dns.mjs bootstrap/bin/prbeacon.mjs bootstrap/bin/pr-preview.mjs \
  bootstrap/bin/renewal.mjs bootstrap/bin/runtime.mjs bootstrap/bin/tencent-api.mjs \
  bootstrap/bin/setup.mjs bootstrap/package.json bootstrap/README.md scripts/install-admin.sh scripts/install-renewal.sh \
  examples/github-actions/build-preview.yml examples/github-actions/publish-preview.yml

metadata="$(mktemp -d)"
trap 'rm -rf "$metadata"' EXIT
client_id="${PR_PREVIEW_ADMIN_CLIENT_ID:-}"
if [ -n "$client_id" ]; then
  case "$client_id" in
    *[!A-Za-z0-9_-]*)
      printf '%s\n' 'Invalid GitHub OAuth Client ID' >&2
      exit 2
      ;;
  esac
  printf '{"clientId":"%s"}\n' "$client_id" > "$metadata/bootstrap-admin.json"
  set -- "$@" -C "$metadata" bootstrap-admin.json
fi

if [ -n "${PRBEACON_BUILD_SHA:-}${PRBEACON_BUILD_TAG:-}" ]; then
  node --input-type=module - "$root" "$metadata/prbeacon-version.json" <<'JS'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const [, , root, destination] = process.argv
const { validateVersion } = await import(new URL('bootstrap/bin/releases.mjs', pathToFileURL(root + '/')))
const version = validateVersion({ sha: process.env.PRBEACON_BUILD_SHA, tag: process.env.PRBEACON_BUILD_TAG })
writeFileSync(destination, JSON.stringify({ ...version, publisherUpdateProtocol: 1 }) + '\n')
JS
  set -- "$@" -C "$metadata" prbeacon-version.json
fi

tar -czf "$output" -C "$root" "$@"
