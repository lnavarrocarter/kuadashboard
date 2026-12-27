---
type: fixed
---

- **A Docker socket KUA may not open says how to get access (#619):** on Linux, connecting this computer's Docker answered only "KUA may not open the Docker socket", because `/var/run/docker.sock` belongs to root and the `docker` group. KUA now names the socket and its group, and the connect dialog, both in the detected sockets and after **Test**, shows the commands to copy: `sudo usermod -aG docker $USER` and then signing out and back in, with a note that the group can act as root, or, when Podman is installed and its rootless socket is not running, `systemctl --user enable --now podman.socket`. KUA never runs them.

<!-- es -->

- **Un socket de Docker que KUA no puede abrir dice cómo dar acceso (#619):** en Linux, conectar el Docker de este computador respondía solo "KUA may not open the Docker socket", porque `/var/run/docker.sock` pertenece a root y al grupo `docker`. Ahora KUA nombra el socket y su grupo, y el diálogo de conexión, tanto en los sockets detectados como después de **Probar**, muestra los comandos para copiar: `sudo usermod -aG docker $USER` y luego cerrar sesión y volver a entrar, con un aviso de que el grupo puede actuar como root, o, si Podman está instalado y su socket sin root no corre, `systemctl --user enable --now podman.socket`. KUA nunca los ejecuta.
