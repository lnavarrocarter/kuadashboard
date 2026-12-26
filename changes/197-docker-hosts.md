---
type: added
---

- **Docker hosts (#197):** a new Docker plugin shows this computer's Docker or Podman (Docker Desktop, Engine, rootless, Colima, OrbStack and Rancher Desktop sockets are detected) or remote hosts over SSH, through the remote socket with no port opened and the host key pinned, or over TCP with mutual TLS. It lists containers, Compose projects, images, volumes and networks, and opens a container's configuration with sensitive environment values masked, its logs (stdout and stderr apart, colours removed, optionally followed) and its CPU, memory, network and disk stats. Read-only: KUA only sends GET requests to the Docker API.

<!-- es -->

- **Hosts Docker (#197):** un nuevo plugin Docker muestra el Docker o Podman de este equipo (detecta los sockets de Docker Desktop, Engine, rootless, Colima, OrbStack y Rancher Desktop) u hosts remotos por SSH, a través del socket remoto sin abrir puertos y con la host key fijada, o por TCP con TLS mutuo. Lista contenedores, proyectos Compose, imágenes, volúmenes y redes, y abre la configuración de un contenedor con los valores sensibles del entorno ocultos, sus logs (stdout y stderr separados, sin colores, con seguimiento opcional) y sus estadísticas de CPU, memoria, red y disco. Solo lectura: KUA solo envía GET a la API de Docker.
