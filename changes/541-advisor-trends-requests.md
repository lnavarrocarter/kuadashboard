---
type: added
---

- **MySQL advisor: trends and requests (#541):** from four days of recorded workload on, the advisor compares the last 24 hours with the usual load. It shows statements slower than usual or reading far more rows than before, hours with unusual load, table growth projected 30 and 90 days, and the quietest hour for maintenance. In the desktop app, **Request change** turns a suggestion (`CREATE INDEX`, `DROP INDEX`, `ANALYZE TABLE`, `OPTIMIZE TABLE` or `SET PERSIST`) into a request you approve, and a server setting can be undone. Agents at level 3 can propose these statements too.

<!-- es -->

- **Advisor MySQL: tendencias y solicitudes (#541):** desde cuatro días de carga registrada, el advisor compara las últimas 24 horas con lo habitual. Muestra sentencias más lentas o que leen muchas más filas que antes, horas con carga inusual, el crecimiento de las tablas proyectado a 30 y 90 días, y la hora más tranquila para mantenimiento. En la app de escritorio, **Solicitar cambio** convierte una sugerencia (`CREATE INDEX`, `DROP INDEX`, `ANALYZE TABLE`, `OPTIMIZE TABLE` o `SET PERSIST`) en una solicitud que tú apruebas, y un ajuste del servidor se puede deshacer. Los agentes en nivel 3 también pueden proponer estas sentencias.
