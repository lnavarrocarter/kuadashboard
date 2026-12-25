---
type: added
---

- **MongoDB in the Databases tab (#548):** the connect dialog takes MongoDB as one server, a replica set (more hosts and its name) or a `mongodb+srv` name, with an optional authentication database, and reads `mongodb://` and `mongodb+srv://` strings with several hosts. The MongoDB view shows the server, connections, cache, replica set members and databases; the collections of a database with their documents, sizes, indexes and how often each is used, and the field types of sampled documents; operations running now and the profiler's slow entries by field name; and the advisor. Agents stay at level 1 for now, and the dialog and the view say so.

<!-- es -->

- **MongoDB en la pestaña Bases de datos (#548):** el diálogo de conexión acepta MongoDB como un servidor, un replica set (más hosts y su nombre) o un nombre `mongodb+srv`, con una base de autenticación opcional, y lee cadenas `mongodb://` y `mongodb+srv://` con varios hosts. La vista MongoDB muestra el servidor, las conexiones, la caché, los miembros del replica set y las bases; las colecciones de una base con sus documentos, tamaños, índices y cuánto se usa cada uno, y los tipos de campo de documentos de muestra; las operaciones en curso y las entradas lentas del profiler por nombre de campo; y el advisor. Por ahora los agentes quedan en nivel 1, y el diálogo y la vista lo dicen.
