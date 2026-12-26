---
title: Docker Hosts
description: Read-only view of Docker and Podman hosts in KUA, local or remote over SSH or TCP with mutual TLS.
---

# Docker hosts

KUA shows a Docker or Podman host in the **Docker** tab: the host, its containers, Compose projects, images, volumes and networks, and for each container its configuration, logs and a stats sample. It only reads: KUA never starts, stops or removes anything. The reads go to the Docker Engine API on this computer or your network, with no cloud cost.

## Turn on the plugin

Docker is a first-party plugin, off by default. Open **Plugins/Connections** (plug icon in the toolbar) and turn **Docker** on; the **Docker** tab appears in the top bar.

## Add a host

Click **+** in the Docker tab and choose how KUA reaches the host:

- **This computer.** KUA looks for the sockets of Docker Desktop, Docker Engine, rootless Docker, Podman, Colima, OrbStack and Rancher Desktop (and `DOCKER_HOST` when it names a socket), and says which ones answer and which ones it may not open. Leave it automatic to use the first that answers, or give the path of a socket or Windows named pipe (`//./pipe/docker_engine`). On Linux, `/var/run/docker.sock` needs the `docker` group; Podman serves its API with `systemctl --user start podman.socket`.
- **SSH.** KUA signs in with a private key or a password and opens the remote Docker socket through the SSH connection (`direct-streamlocal`), so no port is opened on the host. The SSH user needs access to the socket, and `sshd` must allow stream forwarding (`AllowStreamLocalForwarding`, on by default). The first **Test** shows the server's host key: compare it with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server and pin it. A key that changes later is refused.
- **TCP + TLS.** The Docker API of a daemon started with `--tlsverify` (port 2376), with the CA, the client certificate and its key. Plain TCP is accepted only to this computer.

**Test** reads only the engine's version. Keys, passwords and certificates are kept in KUA's encrypted vault.

::: warning Access to a Docker socket is root
Whoever can use a Docker socket can run a privileged container on that host. KUA only sends reads, but add only the hosts you mean to see, and prefer a rootless or Podman socket where you can.
:::

## What you see

- **Overview** — running and stopped containers, Compose projects, images and their size, untagged images, volumes (and how many no container uses), networks, and the host's OS, kernel, CPUs, memory and storage driver.
- **Containers** — name, image, state, published ports, Compose project and service. Click one to see its configuration (command, restart policy, health, user, privileged mode, limits, ports, mounts and environment, with values whose names look sensitive masked, also secret-looking flags of the command), its logs (last 100–5000 lines, stdout and stderr apart, colours removed, optionally followed every 3 s) and stats (CPU, memory, network, disk and PIDs every 5 s).
- **Compose projects, Images, Volumes, Networks** — from the Compose labels and the engine's lists.

A list the engine refuses says so; the others are still shown.

## Advisor and AI agents

The **Advisor** section lists good-practice findings for the host (see [Docker advisor](advisor.md#docker-advisor)). AI agents read the host through MCP within what you allow in the host's settings (pencil icon): **Nothing**, **Inventory, configuration and Advisor** (the default) or **Also container logs and stats**. Raising it needs the KUA desktop app. See [AI agents](ai-agents.md).

## Not yet

Starting, stopping and removing containers, exec into a container, and logs in log intelligence come in later stages.
