---
type: changed
---

- **Database agents on the Free plan (#558):** on Free, AI agents can now use the database tools at level 1 on every connection: `list_database_connections`, `describe_database`, `database_health`, `database_advisor` and `database_workload`, structure and health with no values. Reading rows, `EXPLAIN` and requesting changes (levels 2 and 3) stay in Pro and Team and answer `PLAN_REQUIRED` with what the plan allows. A connection set to level 2 or 3 keeps its setting; on Free, `list_database_connections` tells the agent it works at level 1, and **Databases** and the connect dialog show levels 2 and 3 as Pro with a note. The data viewer, the SQL editor and the database advisor stay on every plan. Other agent tools still need Pro or Team.

<!-- es -->

- **Agentes de bases de datos en el plan Free (#558):** en Free, los agentes de IA ahora pueden usar las herramientas de bases de datos en nivel 1 en todas las conexiones: `list_database_connections`, `describe_database`, `database_health`, `database_advisor` y `database_workload`, es decir estructura y salud, sin valores. Leer filas, `EXPLAIN` y pedir cambios (niveles 2 y 3) siguen en Pro y Team y responden `PLAN_REQUIRED` explicando lo que permite el plan. Una conexión configurada en nivel 2 o 3 conserva ese valor; en Free, `list_database_connections` le dice al agente que trabaja en nivel 1, y **Databases** y el diálogo de conexión muestran los niveles 2 y 3 como Pro con una nota. El visor de datos, el editor SQL y el asesor de bases de datos siguen en todos los planes. Las demás herramientas de agentes siguen necesitando Pro o Team.
