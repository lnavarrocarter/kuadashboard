---
type: added
---

- **Redis and Valkey values, level 2 (#547):** agents at level 2 (Pro or Team) can read one key with the new MCP tool `read_redis_value`. Strings come back up to 4 KiB, and collections give their first 100 items, each up to 512 bytes. Binary data comes back as base64. Keys and hash or stream fields with sensitive names are masked. In the desktop app, a click on a key in Databases → Keys shows you its value in pages that continue, read with the connection's write user when there is one. Values are read only with bounded commands (`GETRANGE`, `LRANGE`, `HSCAN`, `SSCAN`, `ZRANGE`, `XRANGE` with a count), never `GET` or `HGETALL`. The connect dialog and the Redis overview offer level 2.

<!-- es -->

- **Valores de Redis y Valkey, nivel 2 (#547):** los agentes en nivel 2 (Pro o Team) pueden leer una clave con la nueva herramienta MCP `read_redis_value`. Los strings llegan hasta 4 KiB, y las colecciones entregan sus primeros 100 elementos, cada uno de hasta 512 bytes. Los datos binarios llegan en base64. Las claves y los campos de hash o stream con nombres sensibles se enmascaran. En la app de escritorio, un clic en una clave en Bases de datos → Claves te muestra su valor en páginas que continúan, leído con el usuario de escritura de la conexión cuando lo hay. Los valores solo se leen con comandos acotados (`GETRANGE`, `LRANGE`, `HSCAN`, `SSCAN`, `ZRANGE`, `XRANGE` con un límite), nunca `GET` ni `HGETALL`. El diálogo de conexión y el resumen de Redis ofrecen el nivel 2.
