#!/usr/bin/env bash
# For disposable GitHub-hosted Linux runners only. Never run on a deployment host.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && $(id -u) != 0 ]]
root=$(pwd)
operator=prbeacon-ci
if ! command -v dockerd-rootless-setuptool.sh >/dev/null || ! command -v newuidmap >/dev/null; then
  # Hosted runners include Docker binaries but not necessarily Docker's apt source.
  sudo install -m 0755 -d /etc/apt/keyrings
  curl --fail --silent --show-error --location --retry 3 https://download.docker.com/linux/ubuntu/gpg |
    sudo tee /etc/apt/keyrings/prbeacon-docker.asc >/dev/null
  sudo chmod 0644 /etc/apt/keyrings/prbeacon-docker.asc
  codename=$(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/prbeacon-docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' \
    "$(dpkg --print-architecture)" "$codename" | sudo tee /etc/apt/sources.list.d/prbeacon-docker.list >/dev/null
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
sudo mkdir "$stage/repo" "$stage/tmp"
tar --exclude='./.local' --exclude='./state' --exclude='node_modules' -cf - . |
  sudo tar -xf - -C "$stage/repo"
sudo chown -R "$operator:$operator" "$stage"
# setup-node's executable lives outside /home/runner and is readable by this account.
node_dir=$(dirname "$(command -v node)")
run=(sudo runuser -u "$operator" -- env HOME="/home/$operator" XDG_RUNTIME_DIR="/run/user/$uid"
  XDG_CONFIG_HOME="/home/$operator/.config" XDG_DATA_HOME="/home/$operator/.local/share"
  DOCKER_CONFIG="/home/$operator/.docker" DOCKER_HOST="unix:///run/user/$uid/docker.sock"
  DOCKER_CONTEXT= PATH="$node_dir:$PATH" bash -c 'cd "$HOME"; exec "$@"' --)
trap '"${run[@]}" systemctl --user stop docker.service >/dev/null 2>&1 || true' EXIT
"${run[@]}" test -w "/run/user/$uid"
# The hosted image can leave the runner's runtime directory in the user manager.
# Configure the daemon's manager too; the CLI environment alone is insufficient.
"${run[@]}" systemctl --user import-environment HOME XDG_RUNTIME_DIR XDG_CONFIG_HOME XDG_DATA_HOME
if ! "${run[@]}" dockerd-rootless-setuptool.sh install --force; then
  "${run[@]}" journalctl --user --unit docker.service --no-pager -n 60 || true
  exit 1
fi
"${run[@]}" env PRBEACON_ROOTLESS=1 TMPDIR="$stage/tmp" bash -c '
  set -euo pipefail
  cd "$1/repo"
  docker info --format "{{json .SecurityOptions}}"
  node --test bootstrap/test/e2e/version-updates.test.mjs
' -- "$stage"

# Build outside the management sandbox, as the release workflow does. Test the
# consumer in that sandbox, including signature verification and real Docker load.
sha=$(git rev-parse HEAD)
"${run[@]}" mkdir "$stage/assets"
"${run[@]}" env GITHUB_SHA="$sha" bash -c 'cd "$1/repo"; bash scripts/build-version-assets.sh "preview-$2" "$1/assets"' -- "$stage" "$sha"
sudo systemd-run --quiet --wait --pipe --collect --unit=prbeacon-update-acceptance \
  -p "User=$operator" -p NoNewPrivileges=yes -p RestrictSUIDSGID=yes -p PrivateTmp=yes \
  -p ProtectSystem=strict -p "ReadWritePaths=/home/$operator" -p UMask=0077 \
  /usr/bin/env HOME="/home/$operator" XDG_RUNTIME_DIR="/run/user/$uid" \
  DOCKER_CONFIG="/home/$operator/.docker" DOCKER_HOST="unix:///run/user/$uid/docker.sock" \
  DOCKER_CONTEXT= PRBEACON_ROOTLESS=1 TMPDIR="$stage/tmp" PATH="$node_dir:$PATH" \
  LD_LIBRARY_PATH="${LD_LIBRARY_PATH:-}" node "$stage/repo/bootstrap/test/e2e/hardened-stage.mjs" "$stage/assets" "$stage/install" "$sha"

sudo env GITHUB_ACTIONS=true bash "$root/scripts/test-certbot-hook.sh" "$stage/repo" "$operator" "$(command -v node)"
