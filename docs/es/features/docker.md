---
title: Hosts Docker
description: Hosts Docker y Podman en KUA, locales o remotos por SSH o TCP con TLS mutuo, con acciones confirmadas que los agentes de IA pueden solicitar.
---

# Hosts Docker

KUA muestra un host Docker o Podman en la pestaña **Docker**: el host, sus contenedores, proyectos Compose, imágenes, volúmenes y redes, y de cada contenedor su configuración, logs y una muestra de estadísticas. Puedes iniciar, detener, reiniciar y eliminar contenedores y limpiar el host desde la app de escritorio, y los agentes de IA pueden solicitar esas acciones para que las apruebes. Las lecturas y acciones van a la API de Docker Engine de este equipo o de tu red, sin costo de nube.

## Activar el plugin

Docker es un plugin first-party, apagado por defecto. Abre **Plugins/Conexiones** (ícono de enchufe en la barra) y activa **Docker**; la pestaña **Docker** aparece en la barra superior.

## Agregar un host

Haz clic en **+** en la pestaña Docker y elige cómo llega KUA al host:

- **Este computador.** KUA busca los sockets de Docker Desktop, Docker Engine, Docker rootless, Podman, Colima, OrbStack y Rancher Desktop (y `DOCKER_HOST` cuando nombra un socket), y dice cuáles responden y cuáles no puede abrir. Déjalo automático para usar el primero que responda, o da la ruta de un socket o de un named pipe de Windows (`//./pipe/docker_engine`). En Linux el socket del motor suele necesitar permisos primero: ver [Dar acceso a Docker](#dar-acceso-a-docker).
- **SSH.** KUA entra con una llave privada o una contraseña y abre el socket de Docker remoto a través de la conexión SSH (`direct-streamlocal`), así que no se abre ningún puerto en el host. El usuario SSH necesita acceso al socket, y `sshd` debe permitir el reenvío de streams (`AllowStreamLocalForwarding`, activo por defecto). La primera **Prueba** muestra la host key del servidor: compárala con `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` en el servidor y fíjala. Una llave que cambie después se rechaza.
- **TCP + TLS.** La API de Docker de un daemon iniciado con `--tlsverify` (puerto 2376), con la CA, el certificado del cliente y su llave. TCP sin TLS solo se acepta hacia este equipo.

**Probar** solo lee la versión del motor. Llaves, contraseñas y certificados quedan en el almacén cifrado de KUA.

::: warning El acceso al socket de Docker equivale a root
Quien puede usar un socket de Docker puede correr un contenedor privilegiado en ese host. KUA solo envía lecturas, pero agrega solo los hosts que quieras ver y, donde puedas, prefiere un socket rootless o de Podman.
:::

## Dar acceso a Docker

KUA habla con la API de Docker Engine a través de un socket, con el usuario que ejecuta KUA. Si ese usuario no puede abrir el socket, el diálogo de conexión muestra **sin permiso** a su lado, y **Probar** responde que KUA no puede abrirlo. En las versiones posteriores a 2.2.0 el diálogo también muestra los comandos de abajo para copiarlos. KUA nunca los ejecuta por ti.

::: warning Acceso a Docker es acceso a root
Quien puede usar el socket de Docker puede iniciar un contenedor que monte todo el disco, así que poder abrirlo equivale a ser root en esa máquina. Da acceso solo a los usuarios que lo necesitan, y prefiere Podman o Docker rootless cuando alcanzan.
:::

### Linux

`/var/run/docker.sock`, el socket del Docker Engine de sistema, pertenece a root y al grupo `docker` (`srw-rw---- root docker`). Un usuario fuera de ese grupo es rechazado. Elige una de estas opciones:

**1. Unirte al grupo `docker`.** KUA ve los contenedores del Docker Engine de sistema.

```bash
sudo groupadd -f docker          # solo si el grupo todavía no existe
sudo usermod -aG docker $USER
```

Después **cierra sesión y vuelve a entrar**, o reinicia el computador, y abre KUA otra vez. Ciérralo antes desde la bandeja si queda ahí. Un grupo nuevo solo aplica a los programas iniciados después de un nuevo inicio de sesión. `newgrp docker` cambia solo la terminal donde lo escribes, no KUA. Para comprobarlo:

```bash
id -nG                     # la lista incluye docker
docker ps                  # funciona sin sudo
```

**2. Usar Podman sin root.** Sin sudo y sin cerrar sesión. KUA ve los contenedores de Podman, no los del Docker Engine de sistema.

```bash
systemctl --user enable --now podman.socket
ls $XDG_RUNTIME_DIR/podman/podman.sock      # el socket que KUA encuentra solo
```

**3. Usar Docker rootless.** El demonio de Docker corre con tu usuario, con sus propios contenedores. Instálalo con `dockerd-rootless-setuptool.sh install`, siguiendo la guía de Docker para tu distribución. KUA encuentra solo su socket en `$XDG_RUNTIME_DIR/docker.sock`.

De vuelta en KUA, presiona **Detectar de nuevo** en el diálogo de conexión: el socket debería decir **responde**.

### Un host remoto por SSH

La regla es la misma en la otra máquina: el usuario SSH debe poder abrir el socket de Docker allí. En ese host, ejecuta `sudo usermod -aG docker <usuario-ssh>` (o usa su socket de Podman o Docker rootless y da su ruta en el diálogo). La siguiente conexión SSH ya toma el grupo, así que no necesitas cerrar sesión en tu propio computador.

### macOS y Windows

- **macOS:** los sockets de Docker Desktop, Colima, OrbStack y Rancher Desktop te pertenecen, así que no hay nada que hacer. Si ninguno responde, abre primero la aplicación.
- **Windows:** el named pipe de Docker Desktop está abierto a los miembros del grupo local `docker-users`, y el usuario que instaló Docker Desktop ya es uno. Para otro usuario, un administrador lo agrega en **Administración de equipos → Usuarios y grupos locales → Grupos → docker-users** (o ejecuta `net localgroup docker-users <usuario> /add`), y ese usuario cierra sesión y vuelve a entrar.

## Qué ves

- **Resumen** — contenedores en ejecución y detenidos, proyectos Compose, imágenes y su tamaño, imágenes sin tag, volúmenes (y cuántos no usa ningún contenedor), redes, y el sistema operativo, kernel, CPUs, memoria y driver de almacenamiento del host.
- **Contenedores** — nombre, imagen, estado, puertos publicados, proyecto y servicio Compose. Haz clic en uno para ver su configuración (comando, política de reinicio, salud, usuario, modo privilegiado, límites, puertos, montajes y entorno, con los valores de nombres sensibles ocultos, también los de opciones del comando con nombre de secreto), sus logs (últimas 100–5000 líneas, stdout y stderr separados, sin colores, con seguimiento opcional cada 3 s) y estadísticas (CPU, memoria, red, disco y PIDs cada 5 s).
- **Proyectos Compose, Imágenes, Volúmenes, Redes** — desde las etiquetas de Compose y las listas del motor.

Una lista que el motor rechaza lo dice; las demás se siguen mostrando.

## Advisor y agentes de IA

La sección **Advisor** lista los hallazgos de buenas prácticas del host (mira [Advisor de Docker](advisor.md#advisor-de-docker)). Los agentes de IA usan el host por MCP dentro de lo que permitas en la configuración del host (ícono de lápiz): **Nada**, **Inventario, configuración y Advisor** (por defecto), **También logs y estadísticas de contenedores** o **También solicitar acciones**. Cada nivel incluye los anteriores, y subirlo requiere la app de escritorio de KUA. Mira [Agentes de IA](ai-agents.md).

## Acciones

Las acciones corren solo en la app de escritorio de KUA, después de que las confirmes; la versión de navegador y otros programas reciben un rechazo. Cada una queda en el audit log (categoría Docker).

- **Un contenedor:** selecciónalo en **Contenedores** y usa **Iniciar**, **Detener** o **Reiniciar** (detener le da 10 segundos antes de terminarlo a la fuerza), o **Eliminar** para un contenedor detenido: escribes su nombre, se va con su capa de escritura y sus volúmenes con nombre se conservan.
- **Limpiar…** en **Resumen** lista los contenedores detenidos, las imágenes sin tag que no usa ningún contenedor y los volúmenes que no monta ningún contenedor, con el espacio que libera cada uno. Contenedores e imágenes vienen elegidos; los volúmenes guardan datos, así que ninguno viene elegido. KUA nunca llama a un endpoint de prune: revisa otra vez cada elemento elegido y lo elimina por separado, sin forzar, así que uno que volvió a usarse mientras tanto se omite y se informa.

## Solicitudes de agentes de IA

En un host con **También solicitar acciones**, un agente llama a `request_docker_action` con la acción y un motivo. Nada corre: KUA revisa la acción contra el host y la guarda en **Solicitudes** con el contenedor exacto (por id, así que un contenedor recreado con el mismo nombre no se toca) o los elementos exactos de una limpieza y el espacio que liberan. Una insignia en la pestaña Docker y una notificación del sistema avisan que hay una solicitud esperando. **Revisar** la muestra; **Aprobar y ejecutar** la ejecuta desde la app de escritorio y **Rechazar** la cierra. Las solicitudes vencen a las 24 horas, y eliminar el host cancela las pendientes. El agente lee el resultado con `get_docker_action`.

## Log intelligence

**Log intelligence** lista los contenedores del host. **Cachear logs** guarda los logs de un contenedor en la caché local de logs de KUA, la misma que usan los log groups de CloudWatch y los workloads de Kubernetes, así que un contenedor tiene los mismos paneles:
- tasas de error y anomalías contra los 7 días anteriores;
- firmas de errores recurrentes, sin colores de terminal ni el envoltorio de streams de Docker;
- datos sensibles que llegan a los logs;
- búsqueda por significado (ML local), consultas con sintaxis de Logs Insights y escaneos en segundo plano de hasta 5 días;
- refresco automático mientras KUA está abierto.

Un contenedor se guarda por su nombre, así que un servicio de Compose recreado por un deploy continúa su historial; stdout y stderr son streams separados.

KUA lee lo que guarda el motor: las líneas que rotó el driver json-file o local, y los logs de contenedores eliminados, ya no están, así que agrega un contenedor temprano. Un driver de logging que no guarda nada localmente (syslog, fluentd sin dual logging) no tiene nada que leer. Las lecturas van a la API de Docker Engine del host, sin costo de nube. Eliminar el host borra sus logs de contenedores en caché.

Los agentes de IA leen los contenedores en caché con `list_docker_log_containers`, `docker_log_intelligence` y `search_logs` con `provider: "docker"`, en hosts que permiten al menos **También logs y estadísticas de contenedores**.

## Architecture y KUApps

En una aplicación de KUA, **Agregar recursos → Mapa → Docker** previsualiza un host y agrega lo que elijas:
- el motor;
- sus contenedores, cada uno corriendo en el motor, con la dirección en la que responden sus puertos publicados (`127.0.0.1:<puerto>` en este computador, el host SSH o TCP en uno remoto);
- los proyectos Compose, dueños de sus contenedores;
- los volúmenes en uso (un volumen anónimo se nombra según dónde está montado, por ejemplo `shop-db-1:/var/lib/mysql`);
- las redes de usuario.

Cualquier host se puede agregar a cualquier aplicación; el panel permite elegirlo. Es una lectura del inventario por la API de Docker Engine, sin costo de nube. Los recursos pertenecen al scope `docker:<host>`, donde el host es el hostname del motor; KUApps lo asocia a un host Docker y lo verifica leyendo ese nombre. Son solo topología: KUA no recolecta métricas de ellos.

**Hosts Docker en Proxmox VE.** Cuando el mapa también tiene la VM o el contenedor LXC de Proxmox VE en que corre un host Docker, el motor queda enlazado a él (`runs_on`) como relación sugerida para revisar. KUA compara la dirección por la que llega al motor (el host SSH o TCP) con las direcciones del guest, y el hostname del motor con el nombre del guest (la primera etiqueta DNS). No importa cuál de los dos agregues primero al mapa. Si una dirección está en varios guests (un bridge de Docker como `172.17.0.1`) y ningún nombre lo resuelve, o si un nombre se repite, KUA no enlaza nada antes que adivinar. Las direcciones de un guest necesitan el agente QEMU o un contenedor LXC (ver [Proxmox VE](./proxmox.md)); sin ellas solo se compara el nombre.

**Databases**, en el mismo selector, agrega las conexiones de la pestaña Databases, leídas de la bóveda de KUA sin contactar ningún servidor. Una conexión queda enlazada a lo que la sirve cuando el mapa ya lo tiene:
- el recurso cloud desde el que se importó (RDS, Aurora, Cloud SQL), como relación declarada;
- en una conexión directa, el contenedor o la VM que responde en su dirección, como relación sugerida que revisas.

Una conexión por túnel SSH, proxy o SSM solo se enlaza por su recurso cloud: su dirección es la del otro lado.

En el mapa, un recurso Docker ofrece **Abrir en Docker** (un contenedor se abre con su detalle), y una conexión de base de datos, o una base de datos cloud desde la que se importó una conexión, ofrece **Abrir en Databases**.

## Terminal

**Terminal**, en el detalle de un contenedor en ejecución, abre un shell (`/bin/sh`) en ese contenedor en la terminal de KUA, por la API de Docker Engine del host (también por SSH o TCP con TLS). Funciona por líneas, sin TTY: escribe un comando y presiona Enter; stdout y stderr se muestran por separado, y al terminar la sesión se ve el código de salida del shell. Corre con el usuario del contenedor. La sesión solo se abre desde la ventana de KUA (un ticket de consola, como el shell de un pod), queda en el registro de auditoría y se rechaza con el modo solo lectura activo. Los agentes de IA no tienen herramienta para abrirla. Un contenedor sin `/bin/sh` (imágenes distroless) no tiene shell que abrir.
