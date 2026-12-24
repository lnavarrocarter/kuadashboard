---
type: added
---

- **PostgreSQL agent level 3 (#546):** an AI agent can request one `INSERT`, `UPDATE` or `DELETE` on a PostgreSQL table with `preview_database_change`. The request waits in **Requests** until a person approves it in the desktop app.
  - **Rehearsal:** KUA rehearses the change with the write user, triggers and cascades included, and rolls it back. It then shows up to 5 rows before and after, masked.
  - **Approval:** approving checks the change again. It aborts if the rows changed since, if an `UPDATE` would give other values, or if the row count differs. Each applied change keeps a sealed undo. Undoing it is a new request, which aborts if those rows were written again.
  - **Limits for agents:**
    - the table needs a primary or unique key, named with its schema;
    - every schema it names or cascades into must be one agents may use;
    - no subqueries, `RETURNING`, `ON CONFLICT` or DDL, and no change to a key column;
    - at most 500 rows;
    - the read user must be able to read the rows the change targets.

  The connection dialog and **Databases** now offer level 3 for PostgreSQL. The DDL option stays MySQL-only.

<!-- es -->

- **Nivel 3 de agentes en PostgreSQL (#546):** un agente de IA puede pedir un `INSERT`, `UPDATE` o `DELETE` sobre una tabla PostgreSQL con `preview_database_change`. La solicitud espera en **Requests** hasta que una persona la aprueba en la app de escritorio.
  - **Ensayo:** KUA ensaya el cambio con el usuario de escritura, triggers y cascadas incluidos, y lo revierte. Luego muestra hasta 5 filas antes y después, enmascaradas.
  - **Aprobación:** al aprobar se revisa el cambio otra vez. Se aborta si las filas cambiaron desde el ensayo, si un `UPDATE` daría otros valores o si la cantidad de filas no coincide. Cada cambio aplicado guarda cómo deshacerse, sellado. Deshacerlo es una nueva solicitud, que se aborta si esas filas se escribieron otra vez.
  - **Límites para agentes:**
    - la tabla necesita una clave primaria o única, nombrada con su esquema;
    - cada esquema que nombra o al que llega en cascada debe estar permitido para agentes;
    - sin subconsultas, `RETURNING`, `ON CONFLICT` ni DDL, y sin cambiar una columna de la clave;
    - como máximo 500 filas;
    - el usuario de lectura debe poder leer las filas que el cambio toca.

  El diálogo de conexión y **Databases** ahora ofrecen el nivel 3 para PostgreSQL. La opción de DDL sigue siendo solo de MySQL.
