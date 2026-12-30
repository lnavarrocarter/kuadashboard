---
title: Databases
description: MySQL, MariaDB, PostgreSQL, Redis, Valkey, MongoDB, SQLite, DynamoDB y Firestore en una pestaña de KUA, con espacio de trabajo, visor de datos, editor SQL, advisor, cambios revisados y acceso de agentes IA que controlas por conexión.
---

# Databases

La pestaña **Databases** conecta KUA con tus servidores y archivos de bases de datos. Ves la estructura y la salud de cada uno, navegas y editas filas, ejecutas SQL, recibes los hallazgos de un advisor y decides, conexión por conexión, qué pueden hacer los agentes IA. Todo cambio, tuyo o de un agente, se revisa antes de ejecutarse y se puede deshacer.

| Motor | Qué lee KUA | Agentes hasta |
|---|---|---|
| MySQL 8, MariaDB 10.6+ | Esquemas, tablas, columnas, índices, claves foráneas, salud, carga | Nivel 3, DDL incluido |
| PostgreSQL | Esquemas, tablas, vistas materializadas, índices, filas muertas, salud, `pg_stat_statements` | Nivel 3 |
| SQL Server 2016+, Azure SQL, RDS y Cloud SQL para SQL Server | Esquemas, tablas, vistas, índices, claves foráneas, salud, la caché de planes | Nivel 3 |
| Redis, Valkey (un servidor, Sentinel o Cluster) | Memoria, clientes, keyspace, slow log, nombres de claves por `SCAN` | Nivel 3 |
| MongoDB, Atlas, DocumentDB | Bases, colecciones, índices y su uso, tipos de campos muestreados, operaciones | Nivel 3 |
| SQLite (un archivo de este computador) | Tablas, claves, índices, páginas, WAL | Nivel 3 |
| DynamoDB (y DynamoDB Local) | Tablas, claves, capacidad, índices, PITR, TTL, límites | Nivel 3 |
| Firestore (y su emulador) | Configuración de la base, colecciones raíz, índices, políticas TTL | Nivel 3 |

## Activar el plugin

Databases es un plugin propio, apagado por defecto. Abre **Plugins / Conexiones** (ícono de enchufe en la barra) y activa **Databases**; la pestaña **Databases** aparece en la barra superior. Su id interno es `mysql`, así que los enlaces antiguos con `?view=mysql` siguen funcionando.

## Conectar

**Conectar al servidor** abre el diálogo de conexión. Completa los campos o pega una cadena de conexión (`mysql://`, `mariadb://`, `postgres://`, `redis://`, `rediss://`, `mongodb://`, `mongodb+srv://`, `sqlserver://`, o las cadenas ADO.NET `Server=…;Database=…` y JDBC `jdbc:sqlserver://…` de SQL Server), dale a la conexión un nombre, un grupo y un entorno, y presiona **Probar**. **Conectar** guarda solo cuando la prueba pasa. Las contraseñas van a la bóveda cifrada de KUA.

- **Usuario de lectura y de escritura.** KUA lee con un usuario que solo necesita ver estructura y salud; los permisos de cada motor están en la [guía de credenciales](../guide/credentials.md#mysql). Tus ediciones y los cambios que apruebas se ejecutan con un segundo usuario, de escritura, que agregas a la conexión.
- **TLS.** Los certificados se verifican por defecto (`verify`); **Verificar solo la CA** acepta un certificado que no lleva el nombre del host, como el autogenerado de MySQL.
- **Llegar a un servidor privado.** Las pestañas **Túnel SSH** (contraseña o llave, con la llave del host fijada en la primera prueba), **Proxy SOCKS** y **Proxy HTTP**, un **túnel SSM** a través de una instancia con el agente de AWS Systems Manager, o el **Cloud SQL Auth Proxy**. Cada uno corre solo en `127.0.0.1` mientras la conexión está en uso y se cierra tras un minuto sin uso.
- **Importar desde AWS o GCP.** El diálogo lista las instancias RDS, los clústeres Aurora y DocumentDB, las cachés ElastiCache y MemoryDB, las instancias Cloud SQL y Memorystore for Redis de un perfil que ya tienes, con llamadas de listado gratuitas, y completa la conexión. MySQL, MariaDB y PostgreSQL pueden iniciar sesión con IAM de AWS o GCP, y Redis en ElastiCache o MemoryDB con IAM de AWS, en vez de una contraseña guardada.
- **SQL Server** entra con un login SQL, un usuario de dominio Windows (NTLM) o Microsoft Entra ID (la contraseña de un usuario, o el client id y secreto de una app) para Azure SQL. Una instancia con nombre se encuentra con el SQL Browser, o por su puerto a través de un túnel. Los permisos están en la [guía de credenciales](../guide/credentials.md#sql-server).
- **SQLite** toma un archivo elegido con el selector de archivos de la app de escritorio. KUA lo abre en solo lectura en un proceso aparte; los cambios al archivo están apagados hasta que los permites, y KUA copia el archivo antes de cada cambio.
- **DynamoDB y Firestore** usan un perfil de AWS o GCP que KUA ya tiene, sin credenciales nuevas. Para trabajo local se aceptan DynamoDB Local y el emulador de Firestore en este computador.

## Espacio de trabajo

**Databases → Espacio de trabajo** muestra todas las conexiones en un árbol (grupo → conexión → esquema o base → tablas, colecciones o claves) con su motor, una marca de producción y si respondió. Los elementos se abren en pestañas: datos, estructura, diagrama ER, el resumen de la conexión, consultas o la vista propia del motor. Las pestañas y el árbol expandido vuelven cuando KUA se abre otra vez. Ctrl+P busca una tabla en cualquier conexión cargada, Ctrl+W cierra una pestaña y Ctrl+Tab pasa a la siguiente.

Cada conexión tiene además sus secciones: **Resumen**, **Esquemas** (o colecciones, claves, tablas), **Diagrama ER** a partir de las claves foráneas, y **Solicitudes**. El resumen tiene tres pestañas: **Resumen**, **Salud** y **Advisor**.

## Visor de datos y editor SQL

Son para ti, en la app de escritorio; los agentes nunca los usan, y el audit log registra conteos, nunca valores.

- **Datos** muestra las filas de una tabla en páginas de 50 a 500, con orden, filtros por columna, detalle de celda con el JSON formateado y exportación a CSV o JSON. Con un usuario de escritura, las tablas con clave primaria o única se editan en el lugar: celdas, filas nuevas, filas borradas y NULL quedan pendientes hasta que **Revisar y aplicar** (Ctrl+S) muestra las sentencias exactas. Cada cambio comprueba que la fila sigue como la viste, las conexiones de producción piden el nombre de la tabla y **Deshacer** devuelve las filas.
- **Datos de DynamoDB y Firestore** se abre al hacer clic en una tabla o una colección: una grilla con sus campos de primer nivel o los documentos como **JSON**, con filtros, orden, páginas de 25 a 500 y exportación a CSV o JSON. Haz clic en una fila para ver el documento completo. Es de solo lectura y los valores no se enmascaran. Cada página es una lectura facturada: el visor muestra cuánto costó, y volver a una página ya leída no cuesta nada. En DynamoDB, un filtro `clave de partición = valor` se ejecuta como Query, puede usar la clave de orden y permite ordenar por ella; cualquier otro filtro hace un Scan, de 4 MB por página como máximo, y **Siguiente** continúa desde ahí. **Leer por** elige un índice. En Firestore puedes ordenar por cualquier campo (los documentos que no lo tienen quedan fuera), abrir las **subcolecciones** de un documento y recibir el enlace de Firestore cuando una consulta necesita un índice compuesto. En un filtro, `5`, `true` y `null` se leen como tales; escribe `"5"` si es texto.
- **Firestore en modo Datastore** también se conecta: el árbol lista sus kinds, los de un espacio de nombres como `Order (eu)`, y sus entidades se abren en el mismo visor. El editor de consultas, los documentos para agentes de IA (nivel 2) y los cambios aprobados (nivel 3) solo funcionan con bases Firestore nativas.
- **SQL** ejecuta tus propias sentencias, con autocompletado desde el catálogo, snippets y formato. Las lecturas corren en una transacción de solo lectura, hasta 500 filas. Un `INSERT`, `UPDATE` o `DELETE` sobre una tabla con clave abre en cambio una revisión: KUA lo ejecuta con el usuario de escritura, lo revierte y muestra las filas antes y después, y lo aplica solo si toca las mismas filas.
- **Consultas MongoDB** se abren desde **New query** en una conexión MongoDB, Atlas o DocumentDB, en una base o en una colección. Se escriben sentencias de mongosh: `db.orders.find({ status: 'open' }).sort({ at: -1 }).limit(20)`, `aggregate([...])` (con `$lookup` entre colecciones), `countDocuments`, `distinct`, `estimatedDocumentCount`, `show collections` y `use <base>`, con `ObjectId()`, `ISODate()`, `NumberDecimal()` y expresiones regulares. KUA analiza el texto y nunca lo evalúa: las escrituras, `$out`, `$merge` y JavaScript (`$where`, `$function`) se rechazan antes de llegar al servidor. El resultado se ve como tabla, una columna por campo de primer nivel, o como JSON; **Explicar** muestra el plan que elegiría el servidor.
- **Comandos Redis y Valkey** se abren desde **New query** en una conexión Redis o Valkey, o en una de sus bases. Se escribe un comando por línea, como en `redis-cli` (con comillas y escapes `\xNN`); `#` inicia un comentario. El editor solo corre lecturas: `GET`, `MGET`, `HGET`, `HMGET`, `HGETALL`, `SMEMBERS`, `LRANGE`, `ZRANGE` (por índice, con `WITHSCORES` y `REV`), `XRANGE`, `SCAN` y sus `HSCAN`, `SSCAN` y `ZSCAN`, `TYPE`, `TTL`, `EXISTS`, `INFO`, `SLOWLOG GET`, `CONFIG GET` (con las contraseñas ocultas) y otros parecidos. Toda lectura es acotada: un string se lee con `GETRANGE` hasta 512 KiB, un hash o un set con `HSCAN` o `SSCAN`, y un rango se corta al límite de filas. El resultado avisa cuando se cortó. `SCAN` devuelve un cursor y **Página siguiente** continúa desde él; en un cluster recorre los maestros uno por uno. `SELECT n` mueve la pestaña a esa base. Las escrituras, `KEYS`, `FLUSHALL`, `EVAL`, `CONFIG SET` y los comandos que bloquean se rechazan antes de enviar nada. El registro de auditoría guarda el nombre del comando y la base, nunca claves ni valores. El autocompletado ofrece los comandos que el editor corre.
- **PartiQL en DynamoDB** se abre desde **New query** en una conexión DynamoDB o en una de sus tablas. Se escribe un `SELECT` por ejecución, como `SELECT * FROM "orders" WHERE "customer" = 'ana'`, o `FROM "orders"."byStatus"` para un índice. Antes de correrlo, KUA lee la llave de la tabla con `DescribeTable`, que no se cobra. Un `WHERE` que fija la llave de partición con `=` o `IN` corre como Query. Cualquier otro haría un scan de la tabla, así que el editor dice por qué, muestra el tamaño de la tabla y lo máximo que costaría un scan completo, y solo lo corre cuando aprietas **Correr el scan**. Cada ejecución muestra si fue Query o Scan y las unidades de lectura que consumió DynamoDB. En on demand muestra además su precio de lista en us-east-1; con capacidad aprovisionada las unidades salen de la capacidad de la tabla, y DynamoDB Local no cuesta nada. El registro de auditoría guarda lo mismo. KUA le pide a DynamoDB exactamente las filas que faltan y se detiene a las diez páginas, así que un scan con filtro se detiene antes; **Página siguiente** continúa desde el token de DynamoDB. Los resultados se ven como tabla, con las llaves primero, o como JSON. `INSERT`, `UPDATE`, `DELETE` y los parámetros se rechazan antes de llegar a AWS, y el cliente vuelve a rechazar cualquier sentencia que no sea `SELECT`. El autocompletado ofrece las tablas, sus índices como `"tabla"."índice"` y los atributos de la llave. El perfil de AWS necesita `dynamodb:PartiQLSelect`.
- **Lecturas de Firestore** se abren desde **New query** en una conexión Firestore o en una de sus colecciones. Se escribe una lectura encadenada por ejecución, al estilo de los SDK de Firestore: `collection("orders").where("status", "==", "open").orderBy("created", "desc").limit(50)`. También se puede partir con `collectionGroup("notes")` o `doc("users/u1")`, bajar con `.doc("u1").collection("notes")` y agregar `.select("a", "b")` o `.count()`. Los operadores son `==`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not-in`, `array-contains` y `array-contains-any`. Los valores son JSON, más `{"$timestamp": "2026-12-01T00:00:00Z"}`. KUA analiza el texto y nunca lo evalúa: `set`, `add`, `update`, `delete` y similares se rechazan antes de llamar a Firestore. Antes de correr una lectura, la barra de estado muestra lo máximo que puede costar: una lectura por documento hasta el límite de filas, o para `count()` una lectura por cada 1.000 entradas de índice. Después de correrla, el resultado muestra las lecturas que cobró Firestore y su precio de lista en us-central1. Una consulta sin resultados igual cuesta una lectura, y el emulador no cuesta nada. El registro de auditoría guarda lo mismo. Cuando una consulta necesita un índice compuesto que la base no tiene, Firestore la rechaza antes de leer nada. El editor muestra entonces el enlace de Firestore para crear el índice en la consola; KUA nunca crea uno. **Página siguiente** continúa desde el último documento. Los resultados se ven como tabla (con el id del documento primero) o como JSON, sin enmascarar, como en los otros editores. El autocompletado ofrece colecciones, métodos, operadores y los campos que nombran los índices compuestos y las políticas TTL de la colección, más los campos de los resultados ya mostrados en la pestaña: en el nivel 1 KUA no lee ningún documento para muestrearlos.
- **T-SQL** en SQL Server lee con `SELECT` y `WITH … SELECT` (con `TOP` u `OFFSET … FETCH`), `EXPLAIN SELECT …` para el plan estimado y procedimientos de catálogo como `EXEC sp_help 'dbo.orders'`, en una transacción que KUA siempre revierte. Se rechazan `SELECT INTO`, otros procedimientos, `OPENROWSET`, hints de bloqueo, variables y tablas temporales. El autocompletado cita los nombres con `[corchetes]`.

Cerrar KUA con cambios sin guardar en el visor de datos pregunta primero.

## Advisor y carga

**Advisor** revisa una conexión con chequeos deterministas, cada uno con su evidencia y, cuando corresponde, la sentencia que lo corregiría; KUA nunca ejecuta esas sentencias. Con **Registrar la carga** activo, KUA muestrea la conexión cada 5 minutos mientras está abierta y guarda contadores y sentencias normalizadas por 30 días, nunca una fila, un valor de clave ni un documento. Los chequeos de cada motor están en [Advisor](./advisor.md#advisor-mysql).

## Agentes IA

Cada conexión tiene un nivel para agentes, apagado (0) por defecto, que se elige en la pestaña **Agentes IA** del diálogo o en **Resumen**. Solo tú lo subes, y solo desde la app de escritorio.

| Nivel | Los agentes pueden | Planes |
|---|---|---|
| 0 · Apagado | Nada; la conexión no aparece para ellos | — |
| 1 · Estructura | Estructura, salud, advisor y carga registrada; nunca valores | Todos los planes |
| 2 · Leer | También filas, documentos, claves o ítems, con límites y nombres sensibles enmascarados | Pro y Team |
| 3 · Pedir cambios | También proponer un cambio, que apruebas en **Solicitudes** en la app de escritorio | Pro y Team |

Un cambio propuesto se ensaya cuando el motor lo permite, muestra lo que toca antes y después, se aborta si los datos cambiaron entretanto y se puede deshacer. Las lecturas y los cambios en DynamoDB y Firestore los factura el proveedor cloud, y cada respuesta y solicitud muestra su costo. Las herramientas y sus límites están en [Agentes IA](./ai-agents.md#leer-mysql-desde-un-agente).

## Architecture y KUApps

Las conexiones se pueden agregar al mapa de una aplicación de KUA, enlazadas a la base cloud desde la que se importaron o al contenedor o VM que responde en su dirección; en el mapa, **Abrir en Databases** las abre aquí. Ver [Hosts Docker → Architecture y KUApps](./docker.md#architecture-y-kuapps).
