---
type: added
---

- **Changes to SQLite files (#549):** a SQLite connection can allow the person's own changes from the data viewer and the SQL editor. This is off by default and turned on in the connection dialog. Each change is reviewed first, as on the other engines, and can be undone. Before KUA applies it, it copies the file to `sqlite-backups` in its data folder and keeps the last five copies of each file. The SQL editor refuses `ATTACH`, `PRAGMA`, `INSERT OR …`, upserts and file functions. Agents still only read: level 2 is now selectable in the connection's Overview.

<!-- es -->

- **Cambios en archivos SQLite (#549):** una conexión SQLite puede permitir los cambios de la propia persona desde el visor de datos y el editor SQL. Está desactivado por defecto y se activa en el diálogo de la conexión. Cada cambio se revisa primero, como en los otros motores, y se puede deshacer. Antes de aplicarlo, KUA copia el archivo a `sqlite-backups` en su carpeta de datos y guarda las últimas cinco copias de cada archivo. El editor SQL rechaza `ATTACH`, `PRAGMA`, `INSERT OR …`, upserts y funciones de archivos. Los agentes siguen solo leyendo: el nivel 2 ya se puede elegir en el Resumen de la conexión.
