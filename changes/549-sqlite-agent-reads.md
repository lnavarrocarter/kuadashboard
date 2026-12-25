---
type: added
---

- **SQLite rows for agents (#549, level 2):** on Pro and Team, an agent runs one statement that reads rows of a SQLite file with `run_read_query` and sees its plan with `explain_query`. KUA's read-only reader refuses anything that would change the file, and several statements at once. Answers stop at the row limit, and sensitive columns are masked, aliases included. The connection can name more columns to mask.

<!-- es -->

- **Filas SQLite para agentes (#549, nivel 2):** en Pro y Team, un agente ejecuta con `run_read_query` una sentencia que lee filas de un archivo SQLite y ve su plan con `explain_query`. El lector de solo lectura de KUA rechaza todo lo que cambiaría el archivo, y varias sentencias a la vez. Las respuestas se cortan en el límite de filas, y las columnas sensibles se enmascaran, alias incluidos. La conexión puede nombrar más columnas a enmascarar.
