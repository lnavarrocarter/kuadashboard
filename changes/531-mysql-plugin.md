---
type: added
---

- **MySQL plugin, first part (#531):** a new MySQL plugin, off until you turn it on, reads the structure and health of MySQL 8 and MariaDB 10.6+ servers: schemas and tables with their sizes and estimated rows, columns, indexes, foreign keys, the server's status, processes without the text of their statements, lock waits and the slowest normalized queries. It never reads the rows of a table. Each read is a short read-only session with a 10-second limit, and TLS is verified by default (`verify`, `verify-ca` with your server's CA, or `off`). A user with `PROCESS`, `SELECT` on `performance_schema` and `REFERENCES` on each schema is enough. Each connection also records what AI agents may do with it, off by default. The view and the agent tools come next (#532, #533).

<!-- es -->

- **Plugin MySQL, primera parte (#531):** un plugin MySQL nuevo, apagado hasta que lo actives, lee la estructura y la salud de servidores MySQL 8 y MariaDB 10.6+: esquemas y tablas con su tamaño y filas estimadas, columnas, índices, claves foráneas, el estado del servidor, los procesos sin el texto de sus sentencias, las esperas por bloqueos y las consultas normalizadas más lentas. Nunca lee las filas de una tabla. Cada lectura es una sesión corta de solo lectura con un límite de 10 segundos, y TLS se verifica por defecto (`verify`, `verify-ca` con la CA de tu servidor, u `off`). Basta un usuario con `PROCESS`, `SELECT` sobre `performance_schema` y `REFERENCES` sobre cada esquema. Cada conexión guarda además qué pueden hacer los agentes de IA con ella, apagado por defecto. La vista y las herramientas para agentes vienen después (#532, #533).
