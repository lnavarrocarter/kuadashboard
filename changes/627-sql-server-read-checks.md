---
type: security
---

- **SQL Server read checks (#627):** the SQL editor and agent reads now see words the way SQL Server does, so a statement such as `COMMIT` cannot hide after a number, a special space or a carriage return and leave the transaction KUA rolls back. An agent held to some schemas can no longer read other tables by leaving the schema out inside an aggregate (`SELECT COUNT(*) FROM salaries`), nor another database with `db..table`. `sp_spaceused` no longer accepts `@updateusage`.

<!-- es -->

- **Revisión de lecturas en SQL Server (#627):** el editor SQL y las lecturas de agentes ahora separan las palabras como SQL Server, así una sentencia como `COMMIT` no puede esconderse tras un número, un espacio especial o un retorno de carro y salir de la transacción que KUA revierte. Un agente limitado a ciertos esquemas ya no puede leer otras tablas omitiendo el esquema dentro de un agregado (`SELECT COUNT(*) FROM salaries`), ni otra base con `db..tabla`. `sp_spaceused` ya no acepta `@updateusage`.
