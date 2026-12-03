#!/bin/sh
set -eu

fail() { printf '%s\n' "$1" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || fail "Run as root on the intended agent host."
action=${1:-}
binary_dir=/opt/kua-host
config_dir=/etc/kua-host
state_dir=/var/lib/kua-host
unit=/etc/systemd/system/kua-host.service
dropin_dir=/etc/systemd/system/kua-host.service.d
ca_file=$config_dir/ca.crt
for target in "$binary_dir" "$config_dir" "$state_dir" "$unit" "$dropin_dir"; do
  [ ! -L "$target" ] || fail "Refusing an installation target that is a symlink."
done

case "$action" in
  install)
    [ "$#" -eq 5 ] || [ "$#" -eq 6 ] || fail "Usage: install-linux.sh install <binary> <sha256> <config.json> <enrolled-state-directory> [<gateway-ca.crt>]"
    [ ! -e "$binary_dir" ] && [ ! -e "$config_dir" ] && [ ! -e "$state_dir" ] && [ ! -e "$unit" ] && [ ! -e "$dropin_dir" ] || fail "Installation targets already exist; use upgrade for a managed installation."
    ! id kua-host >/dev/null 2>&1 || fail "The kua-host user already exists; refusing to reuse it."
    [ -f "$4" ] && [ ! -L "$4" ] && [ -f "$5/identity.json" ] && [ ! -L "$5/identity.json" ] || fail "Provide a regular configuration file and enrolled identity."
    # A private gateway CA is installed at $ca_file, the only caFile the configuration may name.
    if grep -q '"caFile"' "$4"; then
      grep -Eq '"caFile"[[:space:]]*:[[:space:]]*"/etc/kua-host/ca\.crt"' "$4" || fail "caFile must be /etc/kua-host/ca.crt; pass the CA certificate as the sixth argument."
      [ "$#" -eq 6 ] || fail "The configuration names caFile; pass the gateway CA certificate as the sixth argument."
    fi
    if [ "$#" -eq 6 ]; then
      grep -q '"caFile"' "$4" || fail "A CA certificate was given but the configuration has no caFile; add \"caFile\": \"/etc/kua-host/ca.crt\"."
      [ -f "$6" ] && [ ! -L "$6" ] && grep -q -- '-----BEGIN CERTIFICATE-----' "$6" || fail "Provide the gateway CA as a regular PEM certificate file."
      ! grep -q -- 'PRIVATE KEY' "$6" || fail "The CA file contains a private key; provide only the certificate."
    fi
    ;;
  upgrade|uninstall|grant-docker|revoke-docker)
    [ -f "$binary_dir/.managed" ] && [ "$(cat "$binary_dir/.managed")" = kua-host-v1 ] || fail "Not a managed KUA host installation."
    ;;
  *)
    fail "Usage: install-linux.sh install|upgrade|uninstall|grant-docker|revoke-docker ..."
    ;;
esac

# Docker integration (#376): reading the Docker API needs the docker group, which is
# equivalent to root on this host. It is never granted implicitly.
if [ "$action" = grant-docker ]; then
  [ "$#" -eq 1 ] || fail "grant-docker accepts no extra arguments."
  getent group docker >/dev/null || fail "There is no docker group on this host; is Docker Engine installed?"
  printf '%s\n' 'WARNING: members of the docker group can control Docker and therefore act as root on this host.' \
    'The agent only sends read-only GET requests, but the kua-host account will hold that access.' >&2
  install -d -m 0755 "$dropin_dir"
  printf '%s\n' '# Written by install-linux.sh grant-docker: read-only Docker integration (#376).' \
    '[Service]' 'SupplementaryGroups=docker' > "$dropin_dir/docker.conf"
  chmod 0644 "$dropin_dir/docker.conf"
  systemctl daemon-reload
  # An explicit operator action: do not let earlier starts count against StartLimitBurst.
  systemctl reset-failed kua-host.service 2>/dev/null || true
  systemctl restart kua-host.service
  printf '%s\n' "Docker access granted. Enable integrations.docker in $config_dir/config.json if it is not already."
  exit 0
fi
if [ "$action" = revoke-docker ]; then
  [ "$#" -eq 1 ] || fail "revoke-docker accepts no extra arguments."
  rm -f "$dropin_dir/docker.conf"
  systemctl daemon-reload
  # An explicit operator action: do not let earlier starts count against StartLimitBurst.
  systemctl reset-failed kua-host.service 2>/dev/null || true
  systemctl restart kua-host.service
  printf '%s\n' "Docker access revoked; the docker integration now reports 'forbidden' if it stays enabled."
  exit 0
fi

if [ "$action" = uninstall ]; then
  [ "$#" -eq 1 ] || fail "Uninstall accepts no extra arguments."
  systemctl disable --now kua-host.service
  rm -f "$unit" "$dropin_dir/container.conf" "$dropin_dir/docker.conf"
  [ ! -d "$dropin_dir" ] || rmdir "$dropin_dir"
  systemctl daemon-reload
  rm -f "$state_dir/identity.json" "$state_dir/queue.json" "$state_dir/agent.lock" "$config_dir/config.json" "$ca_file"
  # Database password files (#380) live next to the configuration as <name>.secret.
  rm -f "$config_dir"/*.secret
  rm -f "$binary_dir/kua-host" "$binary_dir/kua-host.previous" "$binary_dir/.managed"
  rmdir "$binary_dir" "$config_dir" "$state_dir"
  userdel kua-host
  printf '%s\n' "Removed the service, agent files and credentials. Revoke its agent ID in KUA separately."
  exit 0
fi

# In a container (LXC, systemd-nspawn…) ProtectKernelTunables and ProtectControlGroups
# remount /proc and /sys inside the sandbox and hide the container's own views (lxcfs),
# so the agent would report the node's memory instead of the container's. The service
# runs as an unprivileged user without capabilities, so it cannot write /proc/sys or
# cgroupfs either way. Other hosts keep both protections.
container_dropin() {
  if command -v systemd-detect-virt >/dev/null 2>&1 && systemd-detect-virt --container --quiet; then
    install -d -m 0755 "$dropin_dir"
    printf '%s\n' '# Written by install-linux.sh: keep the container'"'"'s /proc and /sys views (lxcfs).' \
      '[Service]' 'ProtectKernelTunables=false' 'ProtectControlGroups=false' > "$dropin_dir/container.conf"
    chmod 0644 "$dropin_dir/container.conf"
  fi
}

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
  container_dropin
  systemctl daemon-reload
else
  nologin=$(command -v nologin) || fail "nologin is required."
  useradd --system --user-group --home-dir "$state_dir" --no-create-home --shell "$nologin" kua-host
  install -d -o root -g root -m 0755 "$binary_dir"
  install -d -o root -g kua-host -m 0750 "$config_dir"
  install -d -o kua-host -g kua-host -m 0700 "$state_dir"
  install -m 0755 "$2" "$binary_dir/kua-host"
  install -o kua-host -g kua-host -m 0600 "$4" "$config_dir/config.json"
  install -o kua-host -g kua-host -m 0600 "$5/identity.json" "$state_dir/identity.json"
  if [ "$#" -eq 6 ]; then
    install -o root -g kua-host -m 0640 "$6" "$ca_file"
  fi
  install -m 0644 "$(dirname "$0")/kua-host.service" "$unit"
  printf '%s\n' kua-host-v1 > "$binary_dir/.managed"
  container_dropin
  systemctl daemon-reload
  systemctl enable kua-host.service
fi

started=1
systemctl reset-failed kua-host.service 2>/dev/null || true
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
