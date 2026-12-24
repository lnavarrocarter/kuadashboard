---
type: added
---

- **PostgreSQL advisor and workload recording (#546):** **Databases → Advisor** now reviews PostgreSQL connections on every plan, with checks of their own:
  - redundant, invalid and unused indexes;
  - tables without a primary key;
  - dead rows waiting for `VACUUM`, and autovacuum off on the server or on a table;
  - sequences near their maximum, or near the maximum of the integer column they feed;
  - transaction IDs near wraparound;
  - connections near `max_connections`;
  - slow statements not logged, and `pg_stat_statements` missing;
  - relaxed durability in production;
  - cache hit rate;
  - large tables read by sequential scans.

  The read user only needs `pg_monitor`. **Record workload** also samples PostgreSQL every 5 minutes while KUA is open: transactions, blocks, temporary files, deadlocks, active sessions, and the statements `pg_stat_statements` normalizes. Those samples add checks for heavy statements, temporary files, deadlocks and restarts. Every finding can carry the statement that would fix it, such as `DROP INDEX CONCURRENTLY`, `VACUUM (ANALYZE)` or `ALTER SYSTEM SET`, for you to review. `database_advisor` and `database_workload` work on PostgreSQL connections for AI agents at level 1.

<!-- es -->

- **Advisor PostgreSQL y registro de carga (#546):** **Databases → Advisor** ahora revisa conexiones PostgreSQL en todos los planes, con revisiones propias:
  - índices redundantes, inválidos y sin uso;
  - tablas sin clave primaria;
  - filas muertas esperando `VACUUM`, y autovacuum apagado en el servidor o en una tabla;
  - secuencias cerca de su máximo, o del máximo de la columna entera que alimentan;
  - IDs de transacción cerca de dar la vuelta;
  - conexiones cerca de `max_connections`;
  - sentencias lentas fuera del log, y `pg_stat_statements` ausente;
  - durabilidad relajada en producción;
  - tasa de aciertos de caché;
  - tablas grandes leídas con scans secuenciales.

  El usuario de lectura solo necesita `pg_monitor`. **Registrar carga** también muestrea PostgreSQL cada 5 minutos mientras KUA está abierto: transacciones, bloques, archivos temporales, deadlocks, sesiones activas y las sentencias que normaliza `pg_stat_statements`. Esas muestras suman revisiones de sentencias pesadas, archivos temporales, deadlocks y reinicios. Cada hallazgo puede traer la sentencia que lo corregiría, como `DROP INDEX CONCURRENTLY`, `VACUUM (ANALYZE)` o `ALTER SYSTEM SET`, para que tú la revises. `database_advisor` y `database_workload` funcionan con conexiones PostgreSQL para agentes de IA en nivel 1.
