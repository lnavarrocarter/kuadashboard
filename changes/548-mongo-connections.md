---
type: added
---

- **MongoDB connections at level 1 (#548):** MongoDB, Atlas and DocumentDB connections (engine `mongo`, one host, a replica set or `mongodb+srv`) give agents the server's overview, each database's collections with counts, sizes and index use, the field paths and types of a few sampled documents (computed on the server, so no value leaves it), the operations running now and the profiler's slow entries by field name only. The advisor finds unused and redundant indexes, COLLSCAN queries, frequent filters without an index, long operations, connections near the limit and replica set lag. Writes, `$out`, `$merge`, JavaScript and administration commands are refused. The connect dialog and the MongoDB view come next.

<!-- es -->

- **Conexiones MongoDB en nivel 1 (#548):** las conexiones MongoDB, Atlas y DocumentDB (motor `mongo`, un host, un replica set o `mongodb+srv`) dan a los agentes el resumen del servidor, las colecciones de cada base con conteos, tamaños y uso de índices, las rutas de campos y tipos de unos pocos documentos de muestra (calculados en el servidor, así que ningún valor sale de él), las operaciones en curso y las entradas lentas del profiler solo por nombre de campo. El advisor encuentra índices sin uso y redundantes, consultas COLLSCAN, filtros frecuentes sin índice, operaciones largas, conexiones cerca del límite y retraso del replica set. Se rechazan escrituras, `$out`, `$merge`, JavaScript y comandos de administración. El diálogo de conexión y la vista MongoDB vienen después.
