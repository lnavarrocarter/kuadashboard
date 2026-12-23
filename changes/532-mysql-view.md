---
type: added
---

- **MySQL view (#532):** with the MySQL plugin on, a MySQL tab lists your connections:
  - **Overview:** schemas, tables, and the size of their data and indexes.
  - **Schemas:** a tree of schemas and tables, and each table's columns, indexes and foreign keys.
  - **ER diagram:** drawn from the foreign keys of a schema.
  - **Health:** connections, processes, lock waits and the slowest normalized queries, with what could not be read and why.

  The connection form asks for the host, the read-only user, how TLS is checked (verify, verify CA only, or none), the environment, and what AI agents may do. That level is off by default, can be changed in the overview, and is kept when you edit anything else. The credentials guide shows the grants a user needs.

<!-- es -->

- **Vista MySQL (#532):** con el plugin MySQL activo, una pestaña MySQL lista tus conexiones:
  - **Resumen:** esquemas, tablas y el tamaño de sus datos e índices.
  - **Esquemas:** un árbol de esquemas y tablas, y de cada tabla sus columnas, índices y claves foráneas.
  - **Diagrama ER:** se dibuja con las claves foráneas de un esquema.
  - **Salud:** conexiones, procesos, esperas por bloqueos y las consultas normalizadas más lentas, con lo que no se pudo leer y por qué.

  El formulario de conexión pide el host, el usuario de solo lectura, cómo se verifica TLS (verificar, solo la CA, o sin TLS), el entorno y qué pueden hacer los agentes de IA. Ese nivel viene apagado, se cambia en el resumen y se mantiene al editar cualquier otro dato. La guía de credenciales muestra los permisos que necesita el usuario.
