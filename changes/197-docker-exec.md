---
type: added
---

- **Shell in a Docker container (#197):** **Terminal**, in a running container's detail, opens `/bin/sh` in that container at KUA's terminal, over the host's Docker Engine API (local socket, SSH or TCP with TLS), with stdout and stderr apart and the exit code when the session ends. It opens only from the KUA window through a console ticket, is written to the audit log, is refused in read-only mode, and AI agents have no tool to open it.

<!-- es -->

- **Shell en un contenedor Docker (#197):** **Terminal**, en el detalle de un contenedor en ejecución, abre `/bin/sh` en ese contenedor en la terminal de KUA, por la API de Docker Engine del host (socket local, SSH o TCP con TLS), con stdout y stderr por separado y el código de salida al terminar la sesión. Solo se abre desde la ventana de KUA con un ticket de consola, queda en el registro de auditoría, se rechaza en modo solo lectura y los agentes de IA no tienen herramienta para abrirlo.
