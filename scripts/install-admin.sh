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
uid=$(id -u -- "$operator")
if [ "$uid" -eq 0 ]; then
  printf '%s\n' 'PRBeacon 后台服务需要以非 root 用户运行。' >&2
  exit 2
fi
case " $(id -nG -- "$operator") " in
  *" docker "*|*" sudo "*|*" wheel "*)
    printf '%s\n' '服务账号不能属于 docker、sudo 或 wheel 组。' >&2
    exit 2 ;;
esac
if command -v sudo >/dev/null; then
  sudo_rules=$(LC_ALL=C sudo -ll -U "$operator" 2>&1) || :
  if ! printf '%s\n' "$sudo_rules" | grep -Fq "User $operator is not allowed to run sudo"; then
    printf '%s\n' '无法确认服务账号没有 sudo 权限，请使用独立的低权限账号。' >&2
    exit 2
  fi
fi
runtime="/run/user/$uid"
if ! runuser -u "$operator" -- env -u DOCKER_CONTEXT -u DOCKER_HOST docker --host "unix://$runtime/docker.sock" \
    info --format '{{range .SecurityOptions}}{{println .}}{{end}}' | grep -Fxq 'name=rootless'; then
  printf '%s\n' '请先为服务账号启动 Rootless Docker。' >&2
  exit 2
fi
if runuser -u "$operator" -- test -w /run/docker.sock; then
  printf '%s\n' '服务账号仍可访问 rootful Docker，请撤销权限。' >&2
  exit 2
fi
if ! runuser -u "$operator" -- python3 -c 'import tarfile; assert hasattr(tarfile, "data_filter")'; then
  printf '%s\n' '后台升级需要支持 tarfile.data_filter 的 Python 3，建议使用 Python 3.12+。' >&2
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
After=network-online.target user@$uid.service
Wants=network-online.target user@$uid.service

[Service]
Type=exec
User=$operator
WorkingDirectory=$directory
EnvironmentFile=-$directory/.local/admin.env
Environment=XDG_RUNTIME_DIR=$runtime
Environment=DOCKER_CONFIG=$directory/.local/docker
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
CapabilityBoundingSet=
AmbientCapabilities=
InaccessiblePaths=-/run/docker.sock
ReadWritePaths=$directory
UMask=0077
ExecStart=$node_bin $directory/bootstrap/bin/admin-service.mjs --dir $directory --bundle --rootless --port $port
Restart=on-failure
TimeoutStopSec=5min

[Install]
WantedBy=multi-user.target
UNIT

if [ -L "$unit" ] || { [ -e "$unit" ] && ! cmp -s "$draft" "$unit"; }; then
  printf '%s\n' '已存在不同的 prbeacon-admin.service，请保留原服务，先核对迁移配置。' >&2
  exit 1
fi
runuser -u "$operator" -- install -d -m 0700 "$directory/.local/docker"
if [ ! -e "$unit" ]; then
  if [ -n "$(systemctl show --property=FragmentPath --value prbeacon-admin.service)" ]; then
    printf '%s\n' '系统已有同名服务，请先核对现有配置。' >&2
    exit 1
  fi
  install -m 0644 "$draft" "$unit"
  systemctl daemon-reload
fi
systemctl enable --now prbeacon-admin.service
