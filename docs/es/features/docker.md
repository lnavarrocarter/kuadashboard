---
title: Hosts Docker
description: Vista de solo lectura de hosts Docker y Podman en KUA, locales o remotos por SSH o TCP con TLS mutuo.
---

# Hosts Docker

KUA muestra un host Docker o Podman en la pestaña **Docker**: el host, sus contenedores, proyectos Compose, imágenes, volúmenes y redes, y de cada contenedor su configuración, logs y una muestra de estadísticas. Solo lee: KUA nunca inicia, detiene ni elimina nada. Las lecturas van a la API de Docker Engine de este equipo o de tu red, sin costo de nube.

## Activar el plugin

Docker es un plugin first-party, apagado por defecto. Abre **Plugins/Conexiones** (ícono de enchufe en la barra) y activa **Docker**; la pestaña **Docker** aparece en la barra superior.

## Agregar un host

Haz clic en **+** en la pestaña Docker y elige cómo llega KUA al host:

- **Este computador.** KUA busca los sockets de Docker Desktop, Docker Engine, Docker rootless, Podman, Colima, OrbStack y Rancher Desktop (y `DOCKER_HOST` cuando nombra un socket), y dice cuáles responden y cuáles no puede abrir. Déjalo automático para usar el primero que responda, o da la ruta de un socket o de un named pipe de Windows (`//./pipe/docker_engine`). En Linux, `/var/run/docker.sock` necesita el grupo `docker`; Podman sirve su API con `systemctl --user start podman.socket`.
- **SSH.** KUA entra con una llave privada o una contraseña y abre el socket de Docker remoto a través de la conexión SSH (`direct-streamlocal`), así que no se abre ningún puerto en el host. El usuario SSH necesita acceso al socket, y `sshd` debe permitir el reenvío de streams (`AllowStreamLocalForwarding`, activo por defecto). La primera **Prueba** muestra la host key del servidor: compárala con `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` en el servidor y fíjala. Una llave que cambie después se rechaza.
- **TCP + TLS.** La API de Docker de un daemon iniciado con `--tlsverify` (puerto 2376), con la CA, el certificado del cliente y su llave. TCP sin TLS solo se acepta hacia este equipo.

**Probar** solo lee la versión del motor. Llaves, contraseñas y certificados quedan en el almacén cifrado de KUA.

::: warning El acceso al socket de Docker equivale a root
Quien puede usar un socket de Docker puede correr un contenedor privilegiado en ese host. KUA solo envía lecturas, pero agrega solo los hosts que quieras ver y, donde puedas, prefiere un socket rootless o de Podman.
:::

## Qué ves

- **Resumen** — contenedores en ejecución y detenidos, proyectos Compose, imágenes y su tamaño, imágenes sin tag, volúmenes (y cuántos no usa ningún contenedor), redes, y el sistema operativo, kernel, CPUs, memoria y driver de almacenamiento del host.
- **Contenedores** — nombre, imagen, estado, puertos publicados, proyecto y servicio Compose. Haz clic en uno para ver su configuración (comando, política de reinicio, salud, usuario, modo privilegiado, límites, puertos, montajes y entorno, con los valores de nombres sensibles ocultos, también los de opciones del comando con nombre de secreto), sus logs (últimas 100–5000 líneas, stdout y stderr separados, sin colores, con seguimiento opcional cada 3 s) y estadísticas (CPU, memoria, red, disco y PIDs cada 5 s).
- **Proyectos Compose, Imágenes, Volúmenes, Redes** — desde las etiquetas de Compose y las listas del motor.

Una lista que el motor rechaza lo dice; las demás se siguen mostrando.

## Advisor y agentes de IA

La sección **Advisor** lista los hallazgos de buenas prácticas del host (mira [Advisor de Docker](advisor.md#advisor-de-docker)). Los agentes de IA leen el host por MCP dentro de lo que permitas en la configuración del host (ícono de lápiz): **Nada**, **Inventario, configuración y Advisor** (por defecto) o **También logs y estadísticas de contenedores**. Subirlo requiere la app de escritorio de KUA. Mira [Agentes de IA](ai-agents.md).

## Todavía no

Iniciar, detener y eliminar contenedores, exec en un contenedor y los logs en log intelligence llegan en etapas siguientes.
