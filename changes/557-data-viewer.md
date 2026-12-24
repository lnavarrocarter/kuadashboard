---
type: added
---

- **Data viewer for database tables (#557):** **Databases → Data** shows the rows of a MySQL, MariaDB or PostgreSQL table in a grid. It pages from 50 to 500 rows in key order, sorts by any column, and filters per column (`=`, `≠`, `<`, `>`, contains, starts with, is NULL). Clicking a cell shows its whole value with JSON laid out, and the visible page exports to CSV or JSON. KUA writes the query itself: names come from the catalog and every value is a bound parameter. It reads as the connection's write user when there is one, in a read-only transaction. Rows are shown only in the desktop app and only to the person: AI agents never read rows through the viewer, and the audit log records the table and the row count, never values.

<!-- es -->

- **Visor de datos para tablas (#557):** **Databases → Datos** muestra en una grilla las filas de una tabla MySQL, MariaDB o PostgreSQL. Pagina de 50 a 500 filas en el orden de la clave, ordena por cualquier columna y filtra por columna (`=`, `≠`, `<`, `>`, contiene, empieza con, es NULL). Al hacer clic en una celda se ve su valor completo con el JSON ordenado, y la página visible se exporta a CSV o JSON. KUA arma la consulta: los nombres salen del catálogo y cada valor va como parámetro. Lee con el usuario de escritura de la conexión si tiene uno, en una transacción de solo lectura. Las filas solo se muestran en la app de escritorio y solo a la persona: los agentes de IA nunca leen filas por el visor, y el registro de auditoría anota la tabla y la cantidad de filas, nunca valores.
