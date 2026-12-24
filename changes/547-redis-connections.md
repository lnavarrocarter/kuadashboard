---
type: added
---

- **Redis and Valkey connections, level 1 (#547):** a database connection can be Redis or Valkey (`DB_ENGINE=redis`). It needs no user, its database is a number, and it can use TLS and go through the SSH tunnel or a proxy. KUA reads, never a value:
  - the server, memory against `maxmemory`, clients, hit rate, persistence and the keyspace of each database;
  - the slow log by command name and duration, never its arguments;
  - a summary of clients, never their addresses;
  - latency events;
  - key names with their type, TTL and size, by `SCAN`, which stops at its count and continues from its cursor (never `KEYS`).

  The advisor checks:
  - memory near `maxmemory`, `noeviction` near it, or no `maxmemory` at all;
  - evictions and fragmentation;
  - big keys, and keys without TTL under a `volatile-*` policy;
  - slow commands, and `KEYS` in the slow log;
  - connections near `maxclients`, and rejected connections;
  - failed or missing persistence;
  - the hit rate.

  For AI agents, `describe_database`, `database_health`, `database_advisor` and the new `list_redis_keys` work at level 1. Only read commands ever run: `FLUSHALL`, `FLUSHDB`, `CONFIG SET`, `DEBUG`, `KEYS`, scripts and value reads are refused before they reach the server.

<!-- es -->

- **Conexiones Redis y Valkey, nivel 1 (#547):** una conexión de base de datos puede ser Redis o Valkey (`DB_ENGINE=redis`). No necesita usuario, su base es un número, y puede usar TLS e ir por el túnel SSH o un proxy. KUA lee, nunca un valor:
  - el servidor, la memoria contra `maxmemory`, los clientes, la tasa de aciertos, la persistencia y el keyspace de cada base;
  - el slow log por nombre de comando y duración, nunca sus argumentos;
  - un resumen de los clientes, nunca sus direcciones;
  - los eventos de latencia;
  - los nombres de claves con su tipo, TTL y tamaño, con `SCAN`, que se detiene en su cantidad y sigue desde su cursor (nunca `KEYS`).

  El advisor revisa:
  - memoria cerca de `maxmemory`, `noeviction` cerca de ese límite, o sin `maxmemory`;
  - evicciones y fragmentación;
  - claves grandes, y claves sin TTL con una política `volatile-*`;
  - comandos lentos, y `KEYS` en el slow log;
  - conexiones cerca de `maxclients`, y conexiones rechazadas;
  - persistencia fallida o ausente;
  - la tasa de aciertos.

  Para agentes de IA, `describe_database`, `database_health`, `database_advisor` y la nueva `list_redis_keys` funcionan en nivel 1. Solo se ejecutan comandos de lectura: `FLUSHALL`, `FLUSHDB`, `CONFIG SET`, `DEBUG`, `KEYS`, los scripts y las lecturas de valores se rechazan antes de llegar al servidor.
