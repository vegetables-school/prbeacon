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
  LICENSE NOTICE README.md .env.example docs/tencent-sandbox.md docs/rootless-acceptance.md \
  preview/publish.py preview/manual.py preview/jobs.py preview/catalog.py preview/oidc.py preview/protocol.py preview/storage.py preview/rate_limits.py preview/limits.json \
  bootstrap/bin/admin.mjs bootstrap/bin/admin-audit.mjs bootstrap/bin/admin-access.mjs bootstrap/bin/admin-access-login.mjs bootstrap/bin/admin-previews.mjs bootstrap/bin/admin-manual-sites.mjs bootstrap/admin-ui/dist \
  bootstrap/bin/admin-metrics.mjs bootstrap/bin/admin-visits.mjs bootstrap/bin/cloudflare-domains.mjs bootstrap/bin/preview-domains.mjs bootstrap/bin/worker-certificates.mjs bootstrap/workers/preview.ts bootstrap/workers/wrangler.toml \
  bootstrap/bin/admin-worker.mjs bootstrap/bin/rate-policy.mjs bootstrap/bin/config.mjs bootstrap/bin/repositories.mjs \
  bootstrap/bin/admin-service.mjs bootstrap/bin/auto-updates.mjs bootstrap/bin/releases.mjs bootstrap/bin/registry-preview.mjs bootstrap/bin/update-install.mjs \
  bootstrap/bin/deployment.mjs bootstrap/bin/proxy-trust.mjs bootstrap/bin/tls-health.mjs bootstrap/bin/sync-certificate.mjs bootstrap/bin/managed-dns.mjs bootstrap/bin/prbeacon.mjs bootstrap/bin/pr-preview.mjs \
  bootstrap/bin/renewal.mjs bootstrap/bin/runtime.mjs bootstrap/bin/tencent-api.mjs \
  bootstrap/bin/setup.mjs bootstrap/package.json bootstrap/README.md scripts/install-admin.sh scripts/install-renewal.sh scripts/install-certbot-hook.sh \
  examples/github-actions/build-preview.yml examples/github-actions/publish-preview.yml

metadata="$(mktemp -d)"
trap 'rm -rf "$metadata"' EXIT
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
