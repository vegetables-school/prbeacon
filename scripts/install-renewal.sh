#!/bin/sh
set -eu

if { [ "$#" -lt 3 ] || [ "$#" -gt 4 ]; } || [ "$(id -u)" -ne 0 ]; then
  printf '%s\n' 'Usage: sudo install-renewal.sh /opt/prbeacon service-user /usr/bin/node [unit-prefix]' >&2
  exit 2
fi

directory="$1"
operator="$2"
node_bin="$3"
unit="${4:-prbeacon-renew}"
case "$unit" in ""|*[!A-Za-z0-9_-]*) exit 2 ;; esac
case "$directory:$operator:$node_bin" in
  *[!A-Za-z0-9_./:-]*) printf '%s\n' 'Use simple absolute paths and an existing service username.' >&2; exit 2 ;;
esac
case "$directory:$node_bin" in
  /*:/*) ;;
  *) printf '%s\n' 'Deployment directory and Node.js path must be absolute.' >&2; exit 2 ;;
esac
test -f "$directory/bootstrap/bin/prbeacon.mjs"
test -x "$node_bin"
uid=$(id -u -- "$operator")
test "$uid" -ne 0
command -v flock >/dev/null

cat > "/etc/systemd/system/$unit".service <<UNIT
[Unit]
Description=Renew the PRBeacon TLS certificate
After=network-online.target user@$uid.service
Wants=network-online.target user@$uid.service

[Service]
Type=oneshot
User=$operator
WorkingDirectory=$directory
EnvironmentFile=-$directory/.local/admin.env
Environment=XDG_RUNTIME_DIR=/run/user/$uid
NoNewPrivileges=yes
ProtectSystem=strict
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
CapabilityBoundingSet=
InaccessiblePaths=-/run/docker.sock
ReadWritePaths=$directory
ExecStart=/usr/bin/env PRBEACON_ROOTLESS=1 $node_bin $directory/bootstrap/bin/prbeacon.mjs renew --dir $directory
TimeoutStartSec=10min
UNIT

cat > "/etc/systemd/system/$unit".timer <<'UNIT'
[Unit]
Description=Check the PRBeacon TLS certificate hourly

[Timer]
OnCalendar=hourly
RandomizedDelaySec=5min
Persistent=true

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
systemctl enable --now "$unit.timer"
