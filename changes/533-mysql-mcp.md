---
type: added
---

- **MySQL for AI agents (#533):** the MCP server offers `list_database_connections`, `describe_database` and `database_health` (level 1, no values), and `explain_query` and `run_read_query` (level 2), within the level you give each connection. It is off by default.
  - A read is one checked `SELECT`, `SHOW`, `DESCRIBE` or `EXPLAIN` in a read-only transaction. It is limited to 500 rows and about 256 KiB, and columns whose name looks sensitive are masked.
  - Files, locks, waits, writes, several statements, executable comments and other sessions' statements are refused. A server error that could carry a value comes back as its code only.
  - The connection form can limit the schemas agents read rows from and add columns to mask.
  - Every agent read and refusal is in the audit log, without the values.

<!-- es -->

- **MySQL para agentes de IA (#533):** el servidor MCP ofrece `list_database_connections`, `describe_database` y `database_health` (nivel 1, sin valores), y `explain_query` y `run_read_query` (nivel 2), dentro del nivel que le das a cada conexión. Viene apagado.
  - Una lectura es un `SELECT`, `SHOW`, `DESCRIBE` o `EXPLAIN` revisado, en una transacción de solo lectura. Se limita a 500 filas y unos 256 KiB, y se enmascaran las columnas cuyo nombre parece sensible.
  - Se rechazan archivos, bloqueos, esperas, escrituras, varias sentencias, comentarios ejecutables y sentencias de otras sesiones. Un error del servidor que podría llevar un valor vuelve solo con su código.
  - El formulario de conexión puede limitar los esquemas de los que los agentes leen filas y agregar columnas a enmascarar.
  - Cada lectura y rechazo de un agente queda en el audit log, sin los valores.
