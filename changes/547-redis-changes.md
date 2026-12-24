---
type: added
---

- **Redis and Valkey changes, level 3 (#547):** agents at level 3 (Pro or Team) can request one `SET "key" "value" [EX seconds]`, `DEL "key"` or `EXPIRE "key" seconds` with `preview_database_change`. The request shows the key now and after, and you approve it in the desktop app, in the new Databases → Requests section of a Redis connection.
  - Redis has no rollback, so there is no rehearsal. KUA watches the key and checks it is unchanged since the request, then runs the command in one `MULTI`/`EXEC`. A key written in between aborts the change.
  - `SET` never replaces a key of another type, and `DEL` deletes collections of at most 10,000 items.
  - KUA keeps the key as it was (encrypted, up to 10 MiB). Undo restores it, or deletes a key the change created, and is approved like any other change.
  - The connect dialog takes a write user and masked names for Redis connections, and offers level 3.

<!-- es -->

- **Cambios en Redis y Valkey, nivel 3 (#547):** los agentes en nivel 3 (Pro o Team) pueden pedir un `SET "clave" "valor" [EX segundos]`, `DEL "clave"` o `EXPIRE "clave" segundos` con `preview_database_change`. La solicitud muestra la clave ahora y después, y la apruebas en la app de escritorio, en la nueva sección Bases de datos → Solicitudes de una conexión Redis.
  - Redis no tiene rollback, así que no hay ensayo. KUA vigila la clave y comprueba que no cambió desde la solicitud, y luego corre el comando en un solo `MULTI`/`EXEC`. Si la clave se escribe entremedio, el cambio se aborta.
  - `SET` nunca reemplaza una clave de otro tipo, y `DEL` borra colecciones de a lo más 10.000 elementos.
  - KUA guarda la clave como estaba (cifrada, hasta 10 MiB). Deshacer la restaura, o borra la clave que el cambio creó, y se aprueba como cualquier otro cambio.
  - El diálogo de conexión acepta un usuario de escritura y nombres enmascarados para Redis, y ofrece el nivel 3.
