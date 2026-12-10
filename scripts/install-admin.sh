#!/bin/sh
set -eu

directory="$1"
operator="$2"
node_bin="$3"
port="$4"

if [ "$(id -u)" -ne 0 ] || [ ! -d /run/systemd/system ]; then
  printf '%s\n' '服务安装需要 Linux systemd 和 sudo。' >&2
  exit 2
fi
case "$directory:$operator:$node_bin" in
  *[!A-Za-z0-9_./:-]*) printf '%s\n' '请使用不含空格或特殊字符的安装路径和服务用户名。' >&2; exit 2 ;;
esac
case "$directory:$node_bin" in /*:/*) ;; *) exit 2 ;; esac
case "$operator" in ''|*[!A-Za-z0-9_.-]*|-*) printf '%s\n' '请指定现有的非 root 服务用户。' >&2; exit 2 ;; esac
if [ "$(id -u -- "$operator")" -eq 0 ]; then
  printf '%s\n' 'PRBeacon 后台服务需要以非 root 用户运行。' >&2
  exit 2
fi
case "$port" in ''|*[!0-9]*) exit 2 ;; esac
test "$port" -ge 1024 && test "$port" -le 65535

unit=/etc/systemd/system/prbeacon-admin.service
draft=$(mktemp)
trap 'rm -f "$draft"' EXIT
cat > "$draft" <<UNIT
[Unit]
Description=PRBeacon local management
After=network-online.target
Wants=network-online.target

[Service]
Type=exec
User=$operator
WorkingDirectory=$directory
EnvironmentFile=-$directory/.local/admin.env
ExecStart=$node_bin $directory/bootstrap/bin/admin-service.mjs --dir $directory --bundle --port $port
Restart=on-failure
TimeoutStopSec=5min

[Install]
WantedBy=multi-user.target
UNIT

if [ -L "$unit" ] || { [ -e "$unit" ] && ! cmp -s "$draft" "$unit"; }; then
  printf '%s\n' '已存在不同的 prbeacon-admin.service，请保留原服务，先核对迁移配置。' >&2
  exit 1
fi
if [ ! -e "$unit" ]; then
  if [ -n "$(systemctl show --property=FragmentPath --value prbeacon-admin.service)" ]; then
    printf '%s\n' '系统已有同名服务，请先核对现有配置。' >&2
    exit 1
  fi
  install -m 0644 "$draft" "$unit"
  systemctl daemon-reload
fi
systemctl enable --now prbeacon-admin.service
