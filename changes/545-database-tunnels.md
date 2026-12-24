---
type: added
---

- **SSH tunnels and proxies for database connections (#545):** the connect dialog's **SSH tunnel**, **SOCKS proxy** and **HTTP proxy** tabs reach a database that is not exposed. An SSH tunnel takes a password or a private key with its passphrase, and needs the server's host key pinned. The first test shows the key's `SHA256:` fingerprint to compare and trust, and KUA refuses to connect if the key changes later. SOCKS5 and HTTP CONNECT proxies take an optional user and password. KUA opens the tunnel on `127.0.0.1` only, while the connection is in use, and closes it after a minute idle. TLS is still checked against the database's own host name. A failed test says whether the tunnel, the proxy or the database failed.

<!-- es -->

- **Túneles SSH y proxies para las conexiones a bases de datos (#545):** las pestañas **Túnel SSH**, **Proxy SOCKS** y **Proxy HTTP** del diálogo de conexión llegan a una base que no está expuesta. Un túnel SSH usa una contraseña o una llave privada con su frase, y necesita fijar la host key del servidor. La primera prueba muestra la huella `SHA256:` de la llave para compararla y confiar en ella, y KUA no conecta si la llave cambia después. Los proxies SOCKS5 y HTTP CONNECT aceptan usuario y contraseña opcionales. KUA abre el túnel solo en `127.0.0.1`, mientras se usa la conexión, y lo cierra tras un minuto sin uso. TLS se sigue verificando con el nombre del host de la base. Una prueba fallida dice si falló el túnel, el proxy o la base.
