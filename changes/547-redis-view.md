---
type: added
---

- **Redis and Valkey in the Databases tab (#547):** the connect dialog offers Redis / Valkey. It takes `redis://` and `rediss://` connection strings, needs no user, uses a database number, and offers agent levels 0 and 1 only, without the SQL settings. A Redis connection has its own sections:
  - Overview: memory against `maxmemory`, keys, clients, hit rate, evictions, uptime, persistence, each database's keyspace, and the agent level.
  - Keys: `SCAN` pages by database and pattern, showing type, TTL and size, never values.
  - Health: the slow log by command, clients by last command, and latency events.
  - Advisor: the Redis rules, and the size of the key sample they used.

  The workspace tree labels Redis and Valkey connections and opens no SQL tabs for them.

<!-- es -->

- **Redis y Valkey en la pestaña Bases de datos (#547):** el diálogo de conexión ofrece Redis / Valkey. Acepta cadenas `redis://` y `rediss://`, no exige usuario, usa un número de base de datos y solo ofrece los niveles 0 y 1 para agentes, sin los ajustes SQL. Una conexión Redis tiene sus propias secciones:
  - Resumen: memoria frente a `maxmemory`, claves, clientes, tasa de aciertos, evicciones, tiempo activo, persistencia, el keyspace de cada base y el nivel de agentes.
  - Claves: páginas de `SCAN` por base y patrón, con tipo, TTL y tamaño, nunca valores.
  - Salud: el slow log por comando, los clientes por último comando y los eventos de latencia.
  - Advisor: las reglas Redis y el tamaño de la muestra de claves que usaron.

  El árbol del espacio de trabajo identifica las conexiones Redis y Valkey y no abre pestañas SQL para ellas.
