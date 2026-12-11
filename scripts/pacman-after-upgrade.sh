#!/bin/bash
# pacman runs post_upgrade, not post_install, when a version is already installed.
# The link is recreated because a previous package may have owned it (pacman then removes
# it), and the sandbox mode because every upgrade restores the one in the archive.
ln -sf '/opt/KuaDashboard/kuadashboard' '/usr/bin/kuadashboard'

if ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # SUID chrome-sandbox only where user namespaces are not available.
    chmod 4755 '/opt/KuaDashboard/chrome-sandbox' || true
else
    chmod 0755 '/opt/KuaDashboard/chrome-sandbox' || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi
