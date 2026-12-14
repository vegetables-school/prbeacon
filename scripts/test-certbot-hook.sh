#!/usr/bin/env bash
# Disposable Linux CI runner only; never run this fixture on a deployment host.
set -euo pipefail
if [[ $# != 3 || ${GITHUB_ACTIONS:-} != true || $(id -u) != 0 ]]; then
  echo 'Usage on an ephemeral CI runner: sudo env GITHUB_ACTIONS=true bash scripts/test-certbot-hook.sh SOURCE SERVICE_USER NODE' >&2
  exit 2
fi
source_dir=$1
operator=$2
node_bin=$3
uid=$(id -u "$operator")
[[ $uid != 0 && $node_bin == /* ]]
service_home=$(getent passwd "$operator" | cut -d: -f6)
[[ -d $service_home && $service_home != / ]]
fixture=$(mktemp -d "$service_home/certbot-fixture.XXXXXX")
lineage=prbeacon-fixture-$(openssl rand -hex 6).example.test
hook=/etc/letsencrypt/renewal-hooks/deploy/prbeacon-$lineage
legacy=/etc/letsencrypt/renewal-hooks/deploy/40-$lineage
bad=unknown-$lineage
bad_hook=/etc/letsencrypt/renewal-hooks/deploy/40-$bad
unit="prbeacon-certbot-sync-$(printf '%s' "$fixture:$lineage" | sha256sum | cut -c1-32)"
error_log=$(mktemp /var/tmp/prbeacon-hook-errors.XXXXXX)
cleanup() {
  systemctl disable --now "$unit.timer" >/dev/null 2>&1 || true
  systemctl stop "$unit.service" >/dev/null 2>&1 || true
  rm -f "/etc/systemd/system/$unit.service" "/etc/systemd/system/$unit.timer" "$hook" "$legacy" "$bad_hook" "$error_log"
  if [[ -d /etc/letsencrypt/prbeacon-retired-hooks ]]; then
    while IFS= read -r file; do
      rm -f "$file"
      rmdir "$(dirname "$file")"
    done < <(find /etc/letsencrypt/prbeacon-retired-hooks -type f -name "40-$lineage")
  fi
  systemctl daemon-reload
  rm -rf "/etc/letsencrypt/live/$lineage" "$fixture"
}
trap cleanup EXIT
mkdir -p "$fixture/bootstrap/bin" "/etc/letsencrypt/live/$lineage" /etc/letsencrypt/renewal-hooks/deploy
printf 'fixture certificate\n' > "/etc/letsencrypt/live/$lineage/fullchain.pem"
printf 'fixture private key\n' > "/etc/letsencrypt/live/$lineage/privkey.pem"
chmod 600 "/etc/letsencrypt/live/$lineage/privkey.pem"
cat > "$fixture/bootstrap/bin/sync-certificate.mjs" <<JS
import { readFileSync, writeFileSync } from 'node:fs'
const pair = JSON.parse(readFileSync(0, 'utf8'))
if (process.getuid() !== $uid || process.env.PRBEACON_ROOTLESS !== '1' ||
    pair.chain !== 'fixture certificate\\n' || pair.key !== 'fixture private key\\n') process.exit(1)
writeFileSync(process.argv[2] + '/result.json', JSON.stringify({uid: process.getuid(), inputVerified: true}))
JS
chown -R "$operator:$operator" "$fixture"
cat > "$legacy" <<LEGACY
#!/bin/sh
lineage=/etc/letsencrypt/live/$lineage
cd /opt/prbeacon-previous
# tls/privkey.pem.next
# docker compose restart caddy
exit 89
LEGACY
chmod 700 "$legacy"
bash "$source_dir/scripts/install-certbot-hook.sh" "$fixture" "$operator" "$node_bin" "$lineage"
[[ $(stat -c '%u:%a' "$hook") == 0:700 && ! -e $legacy ]]
retired=$(find /etc/letsencrypt/prbeacon-retired-hooks -type f -name "40-$lineage")
[[ -n $retired && $(stat -c '%u:%a' "$retired") == 0:600 ]]
stamp=$(stat -c '%y' "$fixture/result.json")
RENEWED_LINEAGE=/etc/letsencrypt/live/unrelated "$hook"
[[ $(stat -c '%y' "$fixture/result.json") == "$stamp" ]]
systemctl is-active "$unit.timer"
systemctl start "$unit.service"
cat "$fixture/result.json"
printf '\n'
# Unknown hooks and symlinks must fail before creating the replacement hook.
printf '#!/bin/sh\nexit 88\n' > "$bad_hook"
chmod 700 "$bad_hook"
if bash "$source_dir/scripts/install-certbot-hook.sh" "$fixture" "$operator" "$node_bin" "$bad" >"$error_log" 2>&1; then
  echo 'Unknown hook was not rejected' >&2; exit 1
fi
[[ -f $bad_hook && ! -e /etc/letsencrypt/renewal-hooks/deploy/prbeacon-$bad ]]
rm "$bad_hook"
ln -s "/etc/letsencrypt/live/$lineage/privkey.pem" "$bad_hook"
if bash "$source_dir/scripts/install-certbot-hook.sh" "$fixture" "$operator" "$node_bin" "$bad" >"$error_log" 2>&1; then
  echo 'Symlink hook was not rejected' >&2; exit 1
fi
[[ -L $bad_hook && ! -e /etc/letsencrypt/renewal-hooks/deploy/prbeacon-$bad ]]
printf '%s\n' 'Certificate hook: non-root execution, retry timer, legacy retirement, unknown-hook and symlink rejection passed.'
