---
title: Docker Hosts
description: Docker and Podman hosts in KUA, local or remote over SSH or TCP with mutual TLS, with container log intelligence and confirmed actions that AI agents can request.
---

# Docker hosts

KUA shows a Docker or Podman host in the **Docker** tab: the host, its containers, Compose projects, images, volumes and networks, and for each container its configuration, logs and a stats sample. You can start, stop, restart and remove containers and clean up the host from the desktop app, and AI agents can request those actions for you to approve. The reads and actions go to the Docker Engine API on this computer or your network, with no cloud cost.

## Turn on the plugin

Docker is a first-party plugin, off by default. Open **Plugins/Connections** (plug icon in the toolbar) and turn **Docker** on; the **Docker** tab appears in the top bar.

## Add a host

Click **+** in the Docker tab and choose how KUA reaches the host:

- **This computer.** KUA looks for the sockets of Docker Desktop, Docker Engine, rootless Docker, Podman, Colima, OrbStack and Rancher Desktop (and `DOCKER_HOST` when it names a socket), and says which ones answer and which ones it may not open. Leave it automatic to use the first that answers, or give the path of a socket or Windows named pipe (`//./pipe/docker_engine`). On Linux the engine's socket usually needs permissions first: see [Give KUA access to Docker](#give-kua-access-to-docker).
- **SSH.** KUA signs in with a private key or a password and opens the remote Docker socket through the SSH connection (`direct-streamlocal`), so no port is opened on the host. The SSH user needs access to the socket, and `sshd` must allow stream forwarding (`AllowStreamLocalForwarding`, on by default). The first **Test** shows the server's host key: compare it with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server and pin it. A key that changes later is refused.
- **TCP + TLS.** The Docker API of a daemon started with `--tlsverify` (port 2376), with the CA, the client certificate and its key. Plain TCP is accepted only to this computer.

**Test** reads only the engine's version. Keys, passwords and certificates are kept in KUA's encrypted vault.

::: warning Access to a Docker socket is root
Whoever can use a Docker socket can run a privileged container on that host. KUA only sends reads, but add only the hosts you mean to see, and prefer a rootless or Podman socket where you can.
:::

## Give KUA access to Docker

KUA talks to the Docker Engine API through a socket, as the user that runs KUA. If that user may not open the socket, the connect dialog says **no permission** next to it, and **Test** answers that KUA may not open it. In versions after 2.2.0 the connect dialog also shows the commands below to copy. KUA never runs them for you.

::: warning Access to Docker is access to root
Whoever can use the Docker socket can start a container that mounts the whole disk, so being able to open it is the same as being root on that machine. Give access only to the users who need it, and prefer Podman or rootless Docker where they are enough.
:::

### Linux

`/var/run/docker.sock`, the socket of the system Docker Engine, belongs to root and the `docker` group (`srw-rw---- root docker`). A user outside that group is refused. Choose one of these:

**1. Join the `docker` group.** KUA sees the containers of the system Docker Engine.

```bash
sudo groupadd -f docker          # only if the group does not exist yet
sudo usermod -aG docker $USER
```

Then **sign out and back in**, or restart the computer, and open KUA again. Quit it from the tray first if it stays there. A new group applies only to programs started after a new login. `newgrp docker` changes only the terminal you type it in, not KUA. To check:

```bash
id -nG                     # the list includes docker
docker ps                  # works without sudo
```

**2. Use Podman without root.** No sudo and no new login. KUA sees Podman's containers, not those of the system Docker Engine.

```bash
systemctl --user enable --now podman.socket
ls $XDG_RUNTIME_DIR/podman/podman.sock      # the socket KUA finds by itself
```

**3. Use rootless Docker.** The Docker daemon runs as your user, with its own containers. Install it with `dockerd-rootless-setuptool.sh install`, following Docker's guide for your distribution. KUA finds its socket at `$XDG_RUNTIME_DIR/docker.sock` by itself.

Back in KUA, click **Detect again** in the connect dialog: the socket should say **answers**.

### A remote host over SSH

The rule is the same on the other machine: the SSH user must be able to open the Docker socket there. On that host, run `sudo usermod -aG docker <ssh-user>` (or use its rootless Podman or Docker socket and give its path in the dialog). The next SSH connection picks the group up, so you do not need to sign out of your own computer.

### macOS and Windows

- **macOS:** the sockets of Docker Desktop, Colima, OrbStack and Rancher Desktop belong to you, so there is nothing to do. If nothing answers, start the app first.
- **Windows:** Docker Desktop's named pipe is open to the members of the local `docker-users` group, and the user who installed Docker Desktop is already one. For another user, an administrator adds them in **Computer Management → Local Users and Groups → Groups → docker-users** (or runs `net localgroup docker-users <user> /add`), and that user signs out and back in.

## What you see

- **Overview** — running and stopped containers, Compose projects, images and their size, untagged images, volumes (and how many no container uses), networks, and the host's OS, kernel, CPUs, memory and storage driver.
- **Containers** — name, image, state, published ports, Compose project and service. Click one to see its configuration (command, restart policy, health, user, privileged mode, limits, ports, mounts and environment, with values whose names look sensitive masked, also secret-looking flags of the command), its logs (last 100–5000 lines, stdout and stderr apart, colours removed, optionally followed every 3 s) and stats (CPU, memory, network, disk and PIDs every 5 s).
- **Compose projects, Images, Volumes, Networks** — from the Compose labels and the engine's lists.

A list the engine refuses says so; the others are still shown.

## Advisor and AI agents

The **Advisor** section lists good-practice findings for the host (see [Docker advisor](advisor.md#docker-advisor)). AI agents use the host through MCP within what you allow in the host's settings (pencil icon): **Nothing**, **Inventory, configuration and Advisor** (the default), **Also container logs and stats** or **Also request actions**. Each level includes the ones before, and raising it needs the KUA desktop app. See [AI agents](ai-agents.md).

## Actions

Actions run only in the KUA desktop app, after you confirm them; the browser build and other programs are refused. Each one is recorded in the audit log (category Docker).

- **A container:** select it in **Containers** and use **Start**, **Stop** or **Restart** (stopping gives it 10 seconds before it is killed), or **Remove** for a stopped container: you type its name, its writable layer goes with it and its named volumes stay.
- **Clean up…** in **Overview** lists the stopped containers, untagged images no container uses and volumes no container mounts, with the space each frees. Containers and images come chosen; volumes hold data, so none is chosen. KUA never calls a prune endpoint: it checks each chosen item again and removes it by itself, without force, so an item used again meanwhile is skipped and reported.

## Requests from AI agents

On a host set to **Also request actions**, an agent calls `request_docker_action` with the action and a reason. Nothing runs: KUA checks the action against the host and keeps it in **Requests** with the exact container (by id, so a container recreated with the same name is not touched) or the exact items of a cleanup and the space they free. A badge on the Docker tab and a system notification tell you a request is waiting. **Review** shows it; **Approve and run** runs it from the desktop app and **Reject** closes it. Requests expire after 24 hours, and deleting the host cancels its pending ones. The agent reads the outcome with `get_docker_action`.

## Log intelligence

**Log intelligence** lists the host's containers. **Cache logs** keeps a container's logs in KUA's local log cache, the same one CloudWatch log groups and Kubernetes workloads use, so a container gets the same panels:
- error rates and anomalies against the previous 7 days;
- recurring error signatures, without terminal colours or Docker's stream framing;
- sensitive data reaching the logs;
- search by meaning (Local ML), Logs Insights queries and background scans of up to 5 days;
- automatic refresh while KUA is open.

A container is kept by its name, so a Compose service recreated by a deploy continues its history; stdout and stderr are separate streams.

KUA reads what the engine keeps: lines rotated out by the json-file or local driver, and logs of removed containers, are gone, so cache a container early. A logging driver that keeps nothing locally (syslog, fluentd without dual logging) has nothing to read. Reads go to the host's Docker Engine API, with no cloud cost. Deleting the host removes its cached container logs.

AI agents read cached containers with `list_docker_log_containers`, `docker_log_intelligence` and `search_logs` with `provider: "docker"`, on hosts that allow at least **Also container logs and stats**.

## Architecture and KUApps

In a KUA Application, **Add resources → Map → Docker** previews a host and adds what you pick:
- the engine;
- its containers, each running on the engine, with the address its published ports answer on (`127.0.0.1:<port>` for this computer, the SSH or TCP host for a remote one);
- Compose projects, which own their containers;
- volumes in use (an anonymous volume is named after where it is mounted, such as `shop-db-1:/var/lib/mysql`);
- user networks.

Any host can be added to any application; the panel lets you choose it. One inventory read through the Docker Engine API, with no cloud cost. The resources belong to the scope `docker:<host>`, where the host is the engine's hostname; KUApps binds it to a Docker host and verifies it by reading that name. They are topology only: KUA collects no metrics for them.

**Docker hosts on Proxmox VE.** When the map also has the Proxmox VE VM or LXC container a Docker host runs in, the engine is linked to it (`runs_on`) as a suggested relationship to review. KUA matches by the address it reaches the engine on (the SSH or TCP host) among the guest's addresses, and by the engine's hostname against the guest's name (first DNS label). It does not matter which of the two you add to the map first. When an address is on several guests (a Docker bridge such as `172.17.0.1`) and no name settles it, or a name repeats, KUA links nothing rather than guess. A guest's addresses need the QEMU guest agent or an LXC container (see [Proxmox VE](./proxmox.md)); without them only the name is compared.

**Databases** in the same picker adds the connections of the Databases tab, read from KUA's credential store without contacting any server. A connection is linked to what serves it when the map already has it:
- the cloud resource it was imported from (RDS, Aurora, Cloud SQL), as a declared relationship;
- for a direct connection, the container or VM that answers on its address, as a suggested relationship you review.

A connection through an SSH tunnel, a proxy or SSM is only linked through its cloud resource: its address is the far side's.

On the map, a Docker resource offers **Open in Docker** (a container opens with its detail), and a database connection, or a cloud database a connection was imported from, offers **Open in Databases**.

## Terminal

**Terminal**, in a running container's detail, opens a shell (`/bin/sh`) in that container at KUA's terminal, over the host's Docker Engine API (also through SSH or TCP with TLS). It is line based, without a TTY: type a command and press Enter; stdout and stderr are shown apart, and the end of the session shows the shell's exit code. It runs as the container's user. The session is opened only from the KUA window (a console ticket, like a pod's shell), is written to the audit log, and is refused while read-only mode is on. AI agents have no tool to open it. A container without `/bin/sh` (distroless images) has no shell to open.
