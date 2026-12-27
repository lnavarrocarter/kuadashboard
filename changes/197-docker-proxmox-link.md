---
type: added
---

- **Docker hosts linked to their Proxmox VE guest (#197):** when an application's map has both a Docker host and the Proxmox VE VM or LXC container it runs in, the engine is linked to the guest (`runs_on`) as a suggested relationship, whichever was added first. KUA matches the address it reaches the engine on (the SSH or TCP host) against the guest's addresses, and the engine's hostname against the guest's name. An address on several guests, such as a Docker bridge, with no name to settle it, or a repeated name, links nothing. A direct database connection whose host is a guest's address is now linked to that guest when no container answers on its port; before, only addresses with a port matched, so such a connection was never linked to its VM.

<!-- es -->

- **Hosts Docker enlazados a su guest de Proxmox VE (#197):** cuando el mapa de una aplicación tiene un host Docker y la VM o el contenedor LXC de Proxmox VE en que corre, el motor queda enlazado al guest (`runs_on`) como relación sugerida, sin importar cuál se agregó primero. KUA compara la dirección por la que llega al motor (el host SSH o TCP) con las direcciones del guest, y el hostname del motor con el nombre del guest. Una dirección presente en varios guests, como un bridge de Docker, sin un nombre que lo resuelva, o un nombre repetido, no enlaza nada. Una conexión directa de base de datos cuyo host es la dirección de un guest ahora queda enlazada a ese guest cuando ningún contenedor responde en su puerto; antes solo coincidían direcciones con puerto, así que esa conexión nunca se enlazaba a su VM.
