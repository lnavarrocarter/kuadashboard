#!/bin/sh
set -eu

fail() { printf '%s\n' "$1" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || fail "Run as root on the intended agent host."
action=${1:-}
binary_dir=/opt/kua-host
config_dir=/etc/kua-host
state_dir=/var/lib/kua-host
unit=/etc/systemd/system/kua-host.service
for target in "$binary_dir" "$config_dir" "$state_dir" "$unit"; do
  [ ! -L "$target" ] || fail "Refusing an installation target that is a symlink."
done

case "$action" in
  install)
    [ "$#" -eq 5 ] || fail "Usage: install-linux.sh install <binary> <sha256> <config.json> <enrolled-state-directory>"
    [ ! -e "$binary_dir" ] && [ ! -e "$config_dir" ] && [ ! -e "$state_dir" ] && [ ! -e "$unit" ] || fail "Installation targets already exist; use upgrade for a managed installation."
    ! id kua-host >/dev/null 2>&1 || fail "The kua-host user already exists; refusing to reuse it."
    [ -f "$4" ] && [ ! -L "$4" ] && [ -f "$5/identity.json" ] && [ ! -L "$5/identity.json" ] || fail "Provide a regular configuration file and enrolled identity."
    ;;
  upgrade|uninstall)
    [ -f "$binary_dir/.managed" ] && [ "$(cat "$binary_dir/.managed")" = kua-host-v1 ] || fail "Not a managed KUA host installation."
    ;;
  *)
    fail "Usage: install-linux.sh install|upgrade|uninstall ..."
    ;;
esac

if [ "$action" = uninstall ]; then
  [ "$#" -eq 1 ] || fail "Uninstall accepts no extra arguments."
  systemctl disable --now kua-host.service
  rm -f "$unit"
  systemctl daemon-reload
  rm -f "$state_dir/identity.json" "$state_dir/queue.json" "$state_dir/agent.lock" "$config_dir/config.json"
  rm -f "$binary_dir/kua-host" "$binary_dir/kua-host.previous" "$binary_dir/.managed"
  rmdir "$binary_dir" "$config_dir" "$state_dir"
  userdel kua-host
  printf '%s\n' "Removed the service, agent files and credentials. Revoke its agent ID in KUA separately."
  exit 0
fi

[ "$#" -ge 3 ] || fail "Provide the binary and its trusted SHA-256 digest."
[ "$action" != upgrade ] || [ "$#" -eq 3 ] || fail "Usage: install-linux.sh upgrade <binary> <sha256>"
[ -f "$2" ] && [ ! -L "$2" ] || fail "Provide a regular agent binary."
actual=$(sha256sum -- "$2")
[ "${actual%% *}" = "$3" ] || fail "Binary checksum mismatch."
new_version=$("$2" version)
printf '%s\n' "$new_version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || fail "Agent version must be numeric dotted release metadata."

if [ "$action" = upgrade ]; then
  old_version=$("$binary_dir/kua-host" version)
  first=$(printf '%s\n%s\n' "$old_version" "$new_version" | sort -V | head -n 1)
  [ "$first" = "$old_version" ] && [ "$old_version" != "$new_version" ] || fail "Upgrade requires a newer agent version."
  install -m 0755 "$2" "$binary_dir/kua-host.new"
  systemctl stop kua-host.service
  mv "$binary_dir/kua-host" "$binary_dir/kua-host.previous"
  mv "$binary_dir/kua-host.new" "$binary_dir/kua-host"
else
  nologin=$(command -v nologin) || fail "nologin is required."
  useradd --system --user-group --home-dir "$state_dir" --no-create-home --shell "$nologin" kua-host
  install -d -o root -g root -m 0755 "$binary_dir"
  install -d -o root -g kua-host -m 0750 "$config_dir"
  install -d -o kua-host -g kua-host -m 0700 "$state_dir"
  install -m 0755 "$2" "$binary_dir/kua-host"
  install -o kua-host -g kua-host -m 0600 "$4" "$config_dir/config.json"
  install -o kua-host -g kua-host -m 0600 "$5/identity.json" "$state_dir/identity.json"
  install -m 0644 "$(dirname "$0")/kua-host.service" "$unit"
  printf '%s\n' kua-host-v1 > "$binary_dir/.managed"
  systemctl daemon-reload
  systemctl enable kua-host.service
fi

started=1
systemctl start kua-host.service || started=0
sleep 2
if [ "$started" -eq 0 ] || ! systemctl is-active --quiet kua-host.service; then
  if [ "$action" = upgrade ]; then
    mv "$binary_dir/kua-host.previous" "$binary_dir/kua-host"
    systemctl start kua-host.service
  fi
  fail "Agent failed to start; inspect journalctl -u kua-host. The previous binary was restored for an upgrade."
fi
printf '%s\n' "Agent is active. Verify fresh metrics and self CPU/RSS in KUA."
