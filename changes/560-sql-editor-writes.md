---
type: added
---

- **Writes from the SQL editor, reviewed (#560):** one `INSERT`, `UPDATE` or `DELETE` on one keyed table now opens a review instead of running. KUA locks and reads the rows the statement touches, runs it as the connection's write user and rolls it back, then shows the row count, the rows before and after with the changed cells marked (or the rows deleted or inserted) and a warning when there is no `WHERE`. Apply runs it again and keeps it only if it touches as many rows; production connections ask for the table name; Undo puts the rows back with the data viewer's checks. Joins, upserts, `REPLACE`, `ORDER BY`/`LIMIT`, key changes and more than 500 rows are refused with the reason. New snippets `ins`, `upd` and `del`. The audit log records the table, the kind and the row count, never the SQL or the values.

<!-- es -->

- **Escrituras desde el editor SQL, con revisión (#560):** un `INSERT`, `UPDATE` o `DELETE` sobre una tabla con clave ahora abre una revisión en vez de ejecutarse. KUA bloquea y lee las filas que toca la sentencia, la ejecuta con el usuario de escritura de la conexión y la revierte; luego muestra la cantidad de filas, las filas antes y después con las celdas cambiadas marcadas (o las filas borradas o insertadas) y un aviso cuando no hay `WHERE`. Aplicar la ejecuta de nuevo y solo la conserva si toca la misma cantidad de filas; las conexiones de producción piden el nombre de la tabla; Deshacer devuelve las filas con las comprobaciones del visor de datos. Los joins, upserts, `REPLACE`, `ORDER BY`/`LIMIT`, los cambios de clave y más de 500 filas se rechazan con el motivo. Fragmentos nuevos `ins`, `upd` y `del`. El registro de auditoría anota la tabla, el tipo y la cantidad de filas, nunca el SQL ni los valores.
