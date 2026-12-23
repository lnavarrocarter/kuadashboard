---
type: added
---

- **MySQL changes proposed by AI agents (#534):** at level 3, an agent proposes a change with `preview_database_change`, and you approve or reject it in **MySQL → Requests**. Only the KUA desktop app applies it, after its own confirmation that shows the whole statement. No tool or HTTP route applies a change.
  - KUA accepts one `INSERT`, `UPDATE`, `DELETE` or `REPLACE` on one table, or `CREATE TABLE`, `CREATE INDEX`, `ALTER TABLE` or `DROP INDEX`. It runs them with a second MySQL user that you add to the connection.
  - A change cannot depend on when it runs (no time or random functions, variables or stored functions), and it reads only what the read user may read.
  - Each request shows the rows it touches, the plan, a rehearsal rolled back with rows before and after (masked), cascades, triggers and its risk. DDL and tables with triggers are not rehearsed, and a production connection refuses DDL unless you allow it.
  - When you approve it, KUA rolls the change back if its rows or values differ from the rehearsal.
  - A count on the sidebar and a system notification show new requests. Each step is in the audit log.

<!-- es -->

- **Cambios en MySQL propuestos por agentes de IA (#534):** en el nivel 3, un agente propone un cambio con `preview_database_change`, y tú lo apruebas o rechazas en **MySQL → Solicitudes**. Solo la app de escritorio de KUA lo aplica, tras su propia confirmación, que muestra la sentencia completa. Ninguna herramienta ni ruta HTTP aplica un cambio.
  - KUA acepta un `INSERT`, `UPDATE`, `DELETE` o `REPLACE` sobre una tabla, o `CREATE TABLE`, `CREATE INDEX`, `ALTER TABLE` o `DROP INDEX`. Los ejecuta con un segundo usuario de MySQL que agregas a la conexión.
  - Un cambio no puede depender de cuándo se ejecuta (sin funciones de tiempo o azar, variables ni funciones almacenadas), y lee solo lo que puede leer el usuario de lectura.
  - Cada solicitud muestra las filas que toca, el plan, un ensayo deshecho con filas antes y después (enmascaradas), cascadas, triggers y su riesgo. El DDL y las tablas con triggers no se ensayan, y una conexión de producción rechaza el DDL salvo que lo permitas.
  - Al aprobarlo, KUA deshace el cambio si sus filas o valores difieren del ensayo.
  - Un contador en la barra lateral y una notificación del sistema avisan de las solicitudes nuevas. Cada paso queda en el audit log.
