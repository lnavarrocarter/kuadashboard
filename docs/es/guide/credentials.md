---
description: "Configura credenciales en KUA: perfiles de AWS, SSO y credenciales temporales, configuraciones de gcloud y service accounts, tokens de Vercel, conexiones MySQL y kubeconfigs, cifrados en tu computador."
---

# Configurar credenciales

KuaDashboard guarda perfiles cloud con nombre en su almacén cifrado de credenciales. Abre **Env Manager**, crea un perfil, selecciona el proveedor y completa los campos indicados. Nunca guardes credenciales en el repositorio.

## Vercel

1. Genera un token en [Vercel Account Tokens](https://vercel.com/account/tokens).
2. Crea un perfil Vercel en Env Manager.
3. Ingresa el token en `VERCEL_API_TOKEN`.
4. Para una cuenta de equipo, agrega opcionalmente `VERCEL_TEAM_ID`. El ID aparece en **Team Settings > General**.

El token debe tener acceso a los proyectos o al equipo que deseas administrar. La aplicación Electron también permite autenticación OAuth.

Referencia oficial: [Tokens de acceso de Vercel](https://vercel.com/docs/rest-api/reference/welcome#authentication)

## GCP

Usa una cuenta de servicio para perfiles almacenados o una configuración local de `gcloud`.

1. Crea una cuenta en [Google Cloud IAM](https://console.cloud.google.com/iam-admin/serviceaccounts).
2. Asigna únicamente los roles necesarios para consultar u operar los recursos requeridos.
3. Crea una llave JSON y descárgala una sola vez.
4. Configura `GCP_PROJECT_ID` y pega el JSON completo en `GCP_SERVICE_ACCOUNT_JSON`.

Como alternativa, ejecuta `gcloud auth login` y selecciona la configuración local en KuaDashboard. Referencias oficiales: [Crear llaves de cuentas de servicio](https://cloud.google.com/iam/docs/keys-create-delete) y [Roles de IAM](https://cloud.google.com/iam/docs/understanding-roles).

## AWS

Prefiere credenciales temporales mediante IAM Identity Center (SSO) o un perfil local de AWS CLI. Ejecuta `aws configure sso` y `aws sso login --profile PERFIL`; luego selecciona el perfil detectado.

Para un perfil manual, configura `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` y `AWS_DEFAULT_REGION`. Las credenciales temporales de STS también requieren `AWS_SESSION_TOKEN`.

Asigna permisos de mínimo privilegio. Referencias oficiales: [Autenticación de AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/cli-chap-authentication.html) y [Buenas prácticas de IAM](https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html).

## Kubernetes

KuaDashboard lee kubeconfig desde `KUBECONFIG`, `~/.kube/config`, YAML importado o rutas locales registradas.

1. Obtén un kubeconfig del administrador del clúster o proveedor cloud.
2. Verifícalo con `kubectl config get-contexts` y `kubectl auth can-i get pods --all-namespaces`.
3. Importa el YAML o registra su ruta desde KuaDashboard.
4. Usa una identidad dedicada con los permisos RBAC mínimos necesarios. Evita credenciales con cluster-admin.

Referencias oficiales: [Organizar acceso con kubeconfig](https://kubernetes.io/docs/concepts/configuration/organize-cluster-access-kubeconfig/) y [Buenas prácticas de RBAC](https://kubernetes.io/docs/concepts/security/rbac-good-practices/).
## MySQL

El plugin **Databases** conecta MySQL, MariaDB, PostgreSQL, Redis, MongoDB, SQLite, DynamoDB y Firestore; esta sección trata MySQL (MySQL 8 y MariaDB 10.6+). Lee la estructura y la salud de un servidor y nunca las filas de una tabla. Actívalo en **Plugins**, abre la pestaña **Databases** y pulsa **+** para abrir **Conectar al servidor**. Dale un nombre a la conexión y, si quieres, un grupo como `Prod/EU`: la lista de conexiones se ordena por grupo. **Probar** revisa la conexión sin guardarla y muestra la versión del servidor, la latencia, si `performance_schema` está activo y los permisos del usuario. **Conectar** prueba, guarda y abre la conexión, y no guarda nada si la prueba falla. El botón del lápiz edita la conexión elegida; una contraseña guardada se conserva si dejas su campo vacío.

1. Crea un usuario que vea la estructura pero no los datos:

   ```sql
   CREATE USER 'kua_ro'@'%' IDENTIFIED BY '…';
   GRANT PROCESS ON *.* TO 'kua_ro'@'%';
   GRANT SELECT ON performance_schema.* TO 'kua_ro'@'%';
   -- Uno por esquema que muestre KUA: REFERENCES revela su estructura, no sus filas.
   GRANT REFERENCES ON shop.* TO 'kua_ro'@'%';
   ```

2. En la pestaña **Principal**, completa el host, el puerto (3306 por defecto), el usuario y la contraseña, o activa **Usar cadena de conexión** y pega una URL como `mysql://kua_ro@db.example.lan:3306/shop?ssl-mode=VERIFY_IDENTITY` (también `mariadb://`). La URL rellena los campos. Una **ruta de socket** como `/var/run/mysqld/mysqld.sock` reemplaza el host y el puerto y conecta sin TLS. La contraseña queda en el llavero de este computador.
3. Elige cómo se verifica TLS:
   - **Verificar certificado** revisa el certificado y el nombre del host. Pega la CA del servidor en `MYSQL_CA_PEM` si la emitió una CA en la que este computador no confía, como el certificado que genera MySQL (`ca.pem` en el directorio de datos).
   - **Verificar solo la CA** revisa el certificado con la CA que pegues, pero no el nombre del host. Úsalo cuando el certificado se emitió para otro nombre, como el que genera MySQL, o con un servidor al que llegas por IP a través de un túnel.
   - **Sin TLS** solo corresponde en una red de confianza. Los usuarios de MySQL 8 con `caching_sha2_password` necesitan TLS: KUA no pide la clave del servidor por una conexión sin cifrar.
4. Si a la base no se llega desde este computador, usa la pestaña **Túnel SSH**, **Proxy SOCKS** o **Proxy HTTP** y activa **Conectar a través de…**. El host y el puerto de la pestaña **Principal** pasan a ser la base tal como la ve el servidor SSH o el proxy, por ejemplo `10.0.0.5:3306` o `db.internal`.
   - **Túnel SSH**: servidor, puerto (22), usuario y una contraseña o una llave privada (OpenSSH o PEM, con su frase). La primera **Prueba** muestra la host key del servidor (`SHA256:…`). Compárala con `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` en el servidor y pulsa **Confiar en esta llave y probar de nuevo**. KUA no conecta mientras la llave no esté fijada, ni si después cambia.
   - **Proxy SOCKS** (SOCKS5) y **Proxy HTTP** (CONNECT): host, puerto (1080 o 3128) y, si hace falta, usuario y contraseña.
   - KUA abre el túnel solo en `127.0.0.1`, mientras se usa la conexión, y lo cierra tras un minuto sin uso. TLS se sigue verificando con el nombre del host de la base. Las contraseñas y las llaves quedan en el llavero, y un error dice si falló el túnel, el proxy o la base.
5. En la pestaña **Agentes de IA**, elige el entorno y qué pueden hacer los agentes de IA con la conexión (apagado por defecto; subirlo solo funciona desde la app de escritorio). Para el nivel 2 (lectura), concede `SELECT` sobre lo que pueden leer los agentes, por ejemplo `GRANT SELECT ON shop.* TO 'kua_ro'@'%';`. Si quieres, limita los esquemas de los que leen filas (`MYSQL_AGENT_SCHEMAS`) y agrega partes de nombres de columna a enmascarar (`MYSQL_MASK_COLUMNS`). Ver [Agentes de IA](../features/ai-agents.md#leer-mysql-desde-un-agente).
6. Para el nivel 3 (cambios que apruebas), agrega un segundo usuario en **Cambios aprobados en KUA** (`MYSQL_WRITE_USER`, `MYSQL_WRITE_PASSWORD`, guardada en el llavero) solo con los permisos de escritura que necesiten tus cambios, por ejemplo `GRANT SELECT, INSERT, UPDATE, DELETE, TRIGGER ON shop.* TO 'kua_rw'@'%';` (`TRIGGER` permite a KUA ver los triggers de las tablas). Solo lee para comparar las filas que toca un cambio: lo que lee un cambio se revisa con el usuario de lectura. Ver [Proponer cambios en MySQL](../features/ai-agents.md#proponer-cambios-en-mysql).

Referencias oficiales: [privilegios de MySQL](https://dev.mysql.com/doc/refman/8.4/en/privileges-provided.html) y [conexiones cifradas](https://dev.mysql.com/doc/refman/8.4/en/using-encrypted-connections.html).

## PostgreSQL

Las conexiones PostgreSQL (PostgreSQL 13+, Amazon RDS y Aurora PostgreSQL, Cloud SQL) usan la misma pestaña **Databases** y el mismo diálogo **Conectar a un servidor**: elige **PostgreSQL** como tipo de servidor. KUA lee la estructura (esquemas, tablas, vistas materializadas, columnas, índices con sus expresiones y condiciones, claves foráneas, tamaños y filas muertas) y la salud (conexiones frente a `max_connections`, sesiones que esperan un bloqueo y quién las bloquea, y las sentencias más lentas), nunca las filas de una tabla ni el texto de una sentencia en curso. Por ahora una conexión PostgreSQL ofrece los niveles 0 y 1 para agentes; leer filas, los cambios aprobados en KUA y el asesor llegan en una etapa posterior de #546.

1. Crea un usuario que lea los catálogos y las estadísticas, pero no los datos:

   ```sql
   CREATE ROLE kua_ro LOGIN PASSWORD '…';
   -- Actividad de otras sesiones, esperas de bloqueo y pg_stat_statements; sin acceso a las filas.
   GRANT pg_monitor TO kua_ro;
   GRANT CONNECT ON DATABASE shop TO kua_ro;
   GRANT USAGE ON SCHEMA public TO kua_ro;
   ```

2. Completa el host, el puerto (5432 por defecto), el usuario, la contraseña y la **base de datos** (`postgres` si la dejas vacía: una conexión PostgreSQL lee una base, y sus esquemas aparecen como los esquemas de la vista). Una cadena como `postgresql://kua_ro@db.example.lan:5432/shop?sslmode=verify-full` completa los campos. Para un socket Unix, pon su directorio (`/var/run/postgresql`) en el campo del socket, o escríbelo como `postgresql://kua_ro@/shop?host=/var/run/postgresql`.
3. TLS funciona como en MySQL: `sslmode=verify-full` es **Verificar certificado**, `verify-ca` es **Verificar solo la CA** y `disable` es **Sin TLS**. KUA siempre verifica el certificado, así que `require` se lee como **Verificar certificado**: para un servidor con certificado autofirmado, pega su CA y elige **Verificar solo la CA**. Los túneles SSH y los proxies funcionan igual.
4. Las sentencias más lentas vienen de la extensión `pg_stat_statements` cuando está instalada (`shared_preload_libraries = 'pg_stat_statements'` y luego `CREATE EXTENSION pg_stat_statements;` en la base). KUA lee solo las sentencias cuyos valores PostgreSQL reemplazó por `$1`, `$2`…: los comandos de utilidad como `ALTER ROLE … PASSWORD` nunca se leen.

Referencias oficiales: [roles predefinidos](https://www.postgresql.org/docs/current/predefined-roles.html), [soporte SSL](https://www.postgresql.org/docs/current/libpq-ssl.html) y [pg_stat_statements](https://www.postgresql.org/docs/current/pgstatstatements.html).

## SQL Server

Las conexiones SQL Server (SQL Server 2016 o posterior, Azure SQL Database y Managed Instance, Amazon RDS para SQL Server, Cloud SQL para SQL Server) usan la misma pestaña **Databases**: elige **SQL Server** como tipo de servidor. KUA lee la estructura, la salud y la caché de planes (sentencias agrupadas por query hash, con los literales cambiados por `?`), nunca el texto de una sentencia en curso.

1. Crea un login y un usuario que lean los catálogos y las vistas de administración dinámica:

   ```sql
   -- En master (en Azure SQL Database, crea en cambio un usuario contenido en la base).
   CREATE LOGIN kua_ro WITH PASSWORD = '…';
   GRANT VIEW SERVER STATE TO kua_ro;          -- salud, carga, asesor (en SQL Server 2022 basta VIEW SERVER PERFORMANCE STATE)

   -- En la base.
   CREATE USER kua_ro FOR LOGIN kua_ro;
   GRANT VIEW DEFINITION, VIEW DATABASE STATE TO kua_ro;
   GRANT SHOWPLAN TO kua_ro;                   -- EXPLAIN en el editor y explain_query
   GRANT SELECT ON SCHEMA::dbo TO kua_ro;      -- nivel 2 y el visor de datos, solo los esquemas que elijas
   ```

2. Completa el host, el puerto (1433 por defecto) o una **instancia con nombre**, el usuario, la contraseña y la **base** (vacía, la base predeterminada del login). Una cadena de conexión llena los campos: `Server=tcp:shop.database.windows.net,1433;Database=shop;User ID=kua_ro;Encrypt=True`, `jdbc:sqlserver://db.example.lan\SQLEXPRESS;databaseName=shop` o `sqlserver://kua_ro@db.example.lan:1433/shop`. No se acepta la seguridad integrada de Windows (`Integrated Security=SSPI`): KUA entra con el usuario que escribes.
3. **Inicio de sesión:** un login SQL; **Windows (NTLM)** con el dominio del usuario; **Contraseña de Entra ID** para un usuario de Azure SQL sin MFA; o **App de Entra ID**, con el client id de la app como usuario, su secreto como contraseña y el tenant.
4. TLS está activado y el certificado se verifica por defecto. `TrustServerCertificate=True` se lee como **Verificar solo la CA**: pega la CA del servidor. Una instancia con nombre detrás de un túnel SSH o un proxy necesita su puerto, porque el SQL Browser (UDP 1434) no se alcanza por ahí.
5. Para tus ediciones y los cambios aprobados, el usuario de escritura necesita `SELECT`, `INSERT`, `UPDATE` y `DELETE` sobre las tablas. Para deshacer el borrado de una fila con columna identity, KUA vuelve a escribir su id con `SET IDENTITY_INSERT`, que necesita `ALTER` sobre esa tabla.

Referencias oficiales: [permisos de las vistas de administración dinámica](https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-views/system-dynamic-management-views), [cifrado de la conexión](https://learn.microsoft.com/sql/database-engine/configure-windows/configure-sql-server-encryption) y [autenticación de Microsoft Entra para Azure SQL](https://learn.microsoft.com/azure/azure-sql/database/authentication-aad-overview).

## Espacio de trabajo

**Databases → Espacio de trabajo** es la primera sección de la pestaña: todas las conexiones de bases de datos en un árbol a la izquierda, y lo que abres en pestañas a la derecha.

- **Árbol:** las conexiones por grupo, luego los esquemas (los del sistema al final) y luego las tablas y vistas con sus filas estimadas. Una conexión se lee solo cuando la abres; el punto dice si respondió (verde) o falló (rojo, con el motivo y un botón para reintentar). El filtro de arriba busca tablas en todas las conexiones ya abiertas.
- **Pestañas:** un clic en una tabla abre sus datos en el visor, fijo en esa tabla. Con clic derecho sobre una tabla ves su estructura, abres una consulta sobre ella o copias su nombre; sobre un esquema, abres una consulta o su diagrama ER; sobre una conexión, abres una consulta, su salud, la actualizas o la editas. Doble clic en una conexión abre una consulta. Las pestañas abiertas, la que está al frente y el árbol expandido se guardan en este equipo y vuelven al abrir KUA otra vez; cada pestaña de consulta guarda su propio borrador.
- **Atajos:** Ctrl+P busca una tabla en cualquier conexión cargada (Enter abre los datos, Shift+Enter la estructura), Ctrl+S revisa los cambios pendientes de la pestaña de datos que está al frente, Ctrl+W cierra la pestaña y Ctrl+Tab pasa a la siguiente. Una pestaña con cambios pendientes pregunta antes de cerrarse.

Los cambios pendientes viven solo en la pestaña abierta: no se guardan al cerrar KUA. En la app de escritorio, salir con cambios pendientes (desde el menú, la bandeja, al instalar una actualización o al cerrar la ventana cuando no va a la bandeja) pregunta antes: **Quedarme** mantiene KUA abierto y **Salir y descartar** sale. Ocultar la ventana en la bandeja nunca pregunta, porque no se pierde nada.

## Visor de datos

**Databases → Datos** muestra las filas de una tabla en conexiones MySQL, MariaDB y PostgreSQL. Elige un esquema y una tabla. La grilla pagina las filas (de 50 a 500 por página) en el orden de la clave. Haz clic en una columna para ordenar por ella, y otra vez para invertir el orden. Agrega filtros por columna (`=`, `≠`, `<`, `>`, contiene, empieza con, es NULL). Haz clic en una celda para ver su valor completo, con el JSON ordenado. El texto largo se corta a 2.000 caracteres y los valores binarios se muestran como hex corto. **CSV** y **JSON** exportan la página que ves.

- Las filas solo se muestran en la app de escritorio de KUA, y solo a ti. Un agente de IA nunca lee filas por el visor, sea cual sea el nivel de su conexión. Los agentes leen filas solo con `run_read_query`, según el nivel de la conexión.
- KUA lee las filas con el usuario de escritura de la conexión si tiene uno, y si no con el de lectura, siempre en una transacción de solo lectura. El usuario de lectura recomendado arriba no puede leer filas, a propósito. Agrega un usuario de escritura en la pestaña **Agentes de IA**, o da al usuario de lectura `SELECT` en las tablas que quieras ver.
- El registro de auditoría anota qué tabla viste y cuántas filas, nunca sus valores.
- Una tabla sin clave primaria ni única se puede leer, pero el orden de sus filas entre páginas no está garantizado.

### Editar filas

Cuando la conexión tiene un usuario de escritura y la tabla tiene clave primaria o única, la grilla se puede editar. Nada se escribe hasta que aplicas.

- **Doble clic** en una celda, o selecciónala y presiona **Enter**, para editarla en el lugar. **Tab** pasa a la celda siguiente, **Esc** cancela. El texto largo, los valores con varias líneas y el JSON se abren en el editor bajo la grilla; el JSON se valida antes de guardarlo. **NULL** deja la celda seleccionada en NULL. **Formulario** muestra la fila seleccionada como campos.
- **+ Fila** agrega una fila; las columnas que dejas vacías toman su valor por defecto, y el servidor llena las columnas autoincrementales y de identidad. **Borrar** marca las filas seleccionadas (clic en el número de fila, Ctrl para sumar más). **Revertir** deshace la celda o las filas seleccionadas, **Ctrl+Z** el último cambio.
- Las celdas editadas se ven amarillas, las filas nuevas verdes y las borradas rojas y tachadas. La barra de abajo cuenta las filas con cambios pendientes; paginar, ordenar y filtrar esperan a que los apliques o descartes.
- **Revisar y aplicar** (o **Ctrl+S**) muestra las sentencias exactas con sus valores. KUA las ejecuta en una sola transacción con el usuario de escritura. Cada actualización y borrado verifica que la fila siga como la viste (texto, números, fechas y JSON, comparados exactamente); si alguien la cambió entretanto, no se aplica nada y puedes descartar y recargar.
- En una conexión marcada como producción, escribes el nombre de la tabla para aplicar.
- **Deshacer** en la confirmación deja las filas como estaban, también las borradas, completas. El deshacer se guarda cifrado en tu equipo durante 30 días.
- Un valor largo se carga completo antes de editarlo, así nunca se escribe de vuelta un valor cortado. Las columnas binarias y generadas, y las tablas sin clave, quedan en solo lectura.
- La edición es solo para ti en la app de escritorio: los agentes de IA nunca escriben filas por el visor. El registro de auditoría anota la tabla y cuántas filas se actualizaron, agregaron y borraron, nunca sus valores. Si la base de datos rechaza un cambio (una clave foránea, un valor duplicado), ves su propio mensaje.

## Editor SQL

**Databases → SQL** ejecuta tus propias sentencias en una conexión MySQL, MariaDB o PostgreSQL, en la app de escritorio de KUA.

- Elige el esquema: los nombres sin esquema se resuelven ahí (`USE` en MySQL, `search_path` en PostgreSQL).
- **Ctrl+Enter** ejecuta la sentencia bajo el cursor, o el texto seleccionado. **Ctrl+Shift+Enter** ejecuta cada sentencia en orden y se detiene en el primer error, con una pestaña de resultado por sentencia. Los resultados se ven en una grilla con la cantidad de filas y el tiempo; haz clic en una celda para ver su valor completo, y exporta el resultado a CSV o JSON.
- El autocompletado (al escribir, o con **Ctrl+Espacio**) ofrece las tablas del esquema, las columnas de las tablas de la sentencia (también después de un alias: `o.`), palabras clave y fragmentos: `sel`, `selw`, `cnt`, `grp`, `joi`, `exp`. **Shift+Alt+F** formatea el SQL y **Ctrl+/** comenta líneas.
- El texto que escribes y un historial de las últimas 100 sentencias se guardan por conexión, solo en este equipo. **Historial** las lista con su resultado; haz clic en una para cargarla.
- Las lecturas se ejecutan tal cual: `SELECT`, `WITH`, `SHOW`, `DESCRIBE`, `EXPLAIN` (y `TABLE`, `VALUES` en PostgreSQL), una sentencia a la vez, en una transacción de solo lectura con el usuario y el límite de tiempo del visor, hasta 500 filas.
- **Las escrituras se revisan primero.** Un `INSERT`, `UPDATE` o `DELETE` sobre una tabla con clave primaria o única abre una revisión en vez de ejecutarse:
  - KUA bloquea y lee las filas que toca la sentencia, la ejecuta con el usuario de escritura de la conexión y la revierte. La revisión muestra cuántas filas cambian, las filas antes y después (con las celdas cambiadas marcadas), las filas borradas o insertadas, y avisa cuando no hay `WHERE`.
  - **Aplicar** la ejecuta de nuevo y solo la conserva si toca la misma cantidad de filas que mostró la revisión; si no, no cambia nada y vuelves a revisarla. En una conexión de producción escribes el nombre de la tabla, como en el visor.
  - **Deshacer** devuelve las filas exactamente, con las comprobaciones del visor: una fila que otra persona cambió después no se sobrescribe. Un `INSERT` se puede deshacer cuando KUA conoce las claves nuevas (siempre en PostgreSQL; en MySQL cuando la clave va en los valores, o para una fila con clave autoincremental); si no, la revisión dice que no habrá deshacer.
  - No se aceptan, porque KUA no podría deshacerlos exactamente: joins y varias tablas, `UPDATE … FROM`, `DELETE … USING`, `ORDER BY`/`LIMIT` en una escritura, upserts (`ON DUPLICATE KEY`, `ON CONFLICT`), `REPLACE`, `IGNORE`, cambiar una columna de la clave y más de 500 filas. El DDL, `CALL` y `LOAD` se ejecutan desde otro cliente.
  - **Ejecutar todo** se detiene en una escritura: ejecútala sola con **Ctrl+Enter**. Los fragmentos `ins`, `upd` y `del` empiezan una.
  - La vista previa ejecuta de verdad la sentencia, así que los triggers se disparan y las secuencias o contadores de autoincremento pueden avanzar aunque las filas se reviertan.
- En PostgreSQL, KUA además rechaza las funciones que una transacción de solo lectura no detiene, como `pg_terminate_backend`, `pg_sleep`, `pg_advisory_lock`, `pg_read_file` y `dblink`. Una función escrita por los usuarios de la base sí se ejecuta, y la transacción igual rechaza sus escrituras.
- Los agentes de IA nunca ejecutan sentencias aquí. El registro de auditoría anota el tipo de sentencia, la cantidad de filas y el tiempo, nunca el SQL ni los valores.
