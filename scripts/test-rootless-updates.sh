#!/usr/bin/env bash
# For disposable GitHub-hosted Linux runners only. Never run on a deployment host.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && $(id -u) != 0 ]]
root=$(pwd)
operator=prbeacon-ci
if ! command -v dockerd-rootless-setuptool.sh >/dev/null || ! command -v newuidmap >/dev/null; then
  sudo apt-get update -qq
  sudo apt-get install -y docker-ce-rootless-extras uidmap dbus-user-session slirp4netns
fi
sudo useradd --create-home --shell /bin/bash "$operator"
uid=$(id -u "$operator")
sudo loginctl enable-linger "$operator"
sudo systemctl start "user@$uid.service"
# Ubuntu runner images can restrict user namespaces independently of Docker.
if [[ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
fi
stage=$(sudo mktemp -d /home/$operator/acceptance.XXXXXX)
sudo mkdir "$stage/repo"
tar --exclude='./.local' --exclude='./state' --exclude='node_modules' -cf - . |
  sudo tar -xf - -C "$stage/repo"
sudo chown -R "$operator:$operator" "$stage"
# setup-node's executable lives outside /home/runner and is readable by this account.
node_dir=$(dirname "$(command -v node)")
run=(sudo runuser -u "$operator" -- env HOME="/home/$operator" XDG_RUNTIME_DIR="/run/user/$uid"
  DOCKER_HOST="unix:///run/user/$uid/docker.sock" DOCKER_CONTEXT= PATH="$node_dir:$PATH")
trap '"${run[@]}" systemctl --user stop docker.service >/dev/null 2>&1 || true' EXIT
"${run[@]}" dockerd-rootless-setuptool.sh install --force
"${run[@]}" env PRBEACON_ROOTLESS=1 bash -c '
  set -euo pipefail
  cd "$1/repo"
  docker info --format "{{json .SecurityOptions}}"
  node --test bootstrap/test/e2e/version-updates.test.mjs
' -- "$stage"

sudo env GITHUB_ACTIONS=true bash "$root/scripts/test-certbot-hook.sh" "$stage/repo" "$operator" "$(command -v node)"
