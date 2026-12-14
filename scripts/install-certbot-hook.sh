#!/usr/bin/env bash
set -euo pipefail
if [[ $# != 4 || $(id -u) != 0 ]]; then
  echo 'Usage: sudo install-certbot-hook.sh /opt/prbeacon service-user /usr/bin/node certbot-lineage-name' >&2
  exit 2
fi
directory=$1
operator=$2
node_bin=$3
lineage=$4
[[ $directory == /* && $node_bin == /* && $directory:$operator:$node_bin != *[!A-Za-z0-9_./:-]* ]]
[[ $lineage =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,252}$ ]]
uid=$(id -u -- "$operator")
[[ $uid != 0 ]]
test -f "$directory/bootstrap/bin/sync-certificate.mjs"
test -x "$node_bin"
command -v python3 >/dev/null
# A root-owned hook reads only Certbot's root-owned lineage. All destination
# handling, configuration and Docker commands execute as the service user.
# Inspect first; retire only after the new non-root synchronizer succeeds.
handle_legacy_hook() {
python3 - "$lineage" "$1" <<'PYRETIRE'
from pathlib import Path
import os, sys, tempfile, stat
name, action = sys.argv[1:]
legacy = Path('/etc/letsencrypt/renewal-hooks/deploy') / ('40-' + name)
if legacy.exists() or legacy.is_symlink():
    info = legacy.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0:
        raise SystemExit('The legacy certificate hook must be a root-owned regular file.')
    text = legacy.read_text()
    if not all(marker in text for marker in [
        'cd /opt/prbeacon', 'docker compose', 'tls/privkey.pem.next',
        'lineage=/etc/letsencrypt/live/' + name,
    ]):
        raise SystemExit('An unrecognized legacy hook exists; inspect it before replacing this certificate hook.')
    if action == 'retire':
        retired = Path('/etc/letsencrypt/prbeacon-retired-hooks')
        retired.mkdir(mode=0o700, exist_ok=True)
        info = retired.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            raise SystemExit('The retired-hook directory must be private and root-owned.')
        target = Path(tempfile.mkdtemp(prefix='hook-', dir=retired)) / legacy.name
        os.replace(legacy, target)
        target.chmod(0o600)
        print('Retired the rootful PRBeacon certificate hook; recovery copy:', target)
PYRETIRE
}
handle_legacy_hook check
hook="/etc/letsencrypt/renewal-hooks/deploy/prbeacon-$lineage"
install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
umask 077
cat > "$hook" <<HOOK
#!/usr/bin/env bash
set -euo pipefail
[[ \${RENEWED_LINEAGE:-} == /etc/letsencrypt/live/$lineage ]] || exit 0
python3 - <<'PY' | /usr/sbin/runuser -u '$operator' -- /usr/bin/env PRBEACON_ROOTLESS=1 XDG_RUNTIME_DIR='/run/user/$uid' '$node_bin' '$directory/bootstrap/bin/sync-certificate.mjs' '$directory'
import json
from pathlib import Path
root = Path('/etc/letsencrypt/live/$lineage')
print(json.dumps({'chain': (root / 'fullchain.pem').read_text(), 'key': (root / 'privkey.pem').read_text()}))
PY
HOOK
chmod 700 "$hook"
# Reconcile hourly as well: a deploy-hook can fail while an update holds the
# deployment lock. Certbot will not renew the same certificate again on its next run.
unit="prbeacon-certbot-sync-$(printf '%s' "$directory:$lineage" | sha256sum | cut -c1-32)"
cat > "/etc/systemd/system/$unit.service" <<UNIT
[Unit]
Description=Synchronize the PRBeacon origin certificate
After=network-online.target user@$uid.service
Wants=user@$uid.service

[Service]
Type=oneshot
Environment=RENEWED_LINEAGE=/etc/letsencrypt/live/$lineage
ExecStart=$hook
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
ReadWritePaths=$directory
TimeoutStartSec=5min
UNIT
cat > "/etc/systemd/system/$unit.timer" <<'UNIT'
[Unit]
Description=Retry PRBeacon certificate synchronization hourly

[Timer]
OnCalendar=hourly
RandomizedDelaySec=5min
Persistent=true

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl start "$unit.service"
handle_legacy_hook retire
systemctl enable --now "$unit.timer"
printf '%s\n' "Installed $hook and $unit.timer. Run certbot renew --dry-run --run-deploy-hooks, then verify origin TLS."
