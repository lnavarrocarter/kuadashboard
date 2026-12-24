---
type: added
---

- **Databases tab and connect dialog (#544):** the MySQL tab is now **Databases**, and its connections are listed by group. **Connect to a server** creates and edits MySQL and MariaDB connections. Each connection has a name, a group and a server type, and can be filled in from fields or a `mysql://`/`mariadb://` connection string, with an optional Unix socket and default database. **Test** checks the connection without saving it: version, latency, `performance_schema` and the user's grants, plus the write user when there is one. **Connect** saves only when the test passes. What agents may do moves to the dialog's **AI agents** tab and still needs the desktop app to be raised. The other engines of epic #552 and SSH tunnels and proxies (#545) show as coming soon. Links with `?view=mysql` keep working, and `?view=databases` opens the same tab.

<!-- es -->

- **Pestaña Databases y diálogo de conexión (#544):** la pestaña MySQL ahora se llama **Databases** y sus conexiones se listan por grupo. **Conectar al servidor** crea y edita conexiones MySQL y MariaDB. Cada conexión tiene nombre, grupo y tipo de servidor, y se completa con campos o con una cadena `mysql://`/`mariadb://`, con socket Unix y base por defecto opcionales. **Probar** revisa la conexión sin guardarla: versión, latencia, `performance_schema` y permisos del usuario, y también el usuario de escritura si lo hay. **Conectar** guarda solo si la prueba pasa. Lo que pueden hacer los agentes pasa a la pestaña **Agentes de IA** del diálogo y subirlo sigue exigiendo la app de escritorio. Los demás motores de la épica #552 y los túneles SSH y proxies (#545) aparecen como próximamente. Los enlaces con `?view=mysql` siguen funcionando y `?view=databases` abre la misma pestaña.
