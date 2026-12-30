---
title: Advisor — Buenas prácticas, riesgos aceptados y evolución de la postura
description: Chequeos deterministas de buenas prácticas para AWS, GCP, Kubernetes y aplicaciones de KUApps en KUA, con hallazgos aceptados o silenciados y la evolución de la postura.
---

# Advisor

El **Advisor** revisa buenas prácticas con chequeos deterministas sobre datos que KUA ya tiene, o sobre APIs de control gratuitas: sin IA y sin llamadas con costo. Aparece en los resúmenes de AWS, GCP y Kubernetes (seguridad, infraestructura, arquitectura y desarrollo) y, con la mirada de producto, en cada aplicación de KUApps (objetivos, responsable, camino de release y telemetría).

El Advisor es parte de los planes **Pro** y **Team**. En Free muestra cuántos chequeos pasan y cuántos hallazgos hay por categoría y severidad, sin los recursos ni cómo corregirlos.

## Hallazgos y puntaje

Cada hallazgo muestra su severidad, los recursos afectados (hasta 10, con el total) y un enlace a la documentación del proveedor. El puntaje junto al título cuenta los chequeos que pasan sobre los que se pudieron ejecutar; las fuentes que KUA no pudo leer (por falta de permisos) se listan aparte, para que "todo bien" nunca se confunda con "no se pudo revisar".

Para pasarle los hallazgos a un agente de código, consulta [Agentes IA](./ai-agents).

## Chequeos de SageMaker AI

::: warning Versión de desarrollo
Estos chequeos no son parte de KUA 2.2.3. El [changelog](/es/changelog) dice en qué versión se publican.
:::

El Advisor de AWS también revisa los recursos de SageMaker AI de la región, con llamadas `List*` y `Describe*`, que no tienen costo:

| Categoría | Chequeo | Severidad |
| --- | --- | --- |
| Seguridad | Notebooks con [acceso root](https://docs.aws.amazon.com/sagemaker/latest/dg/nbi-root-access.html) | Media |
| Seguridad | Notebooks con [acceso directo a internet](https://docs.aws.amazon.com/sagemaker/latest/dg/appendix-notebook-and-internet-access.html) | Media |
| Seguridad | Dominios cuyo tráfico de Studio no pasa solo por tu VPC | Baja |
| Seguridad | Notebooks y dominios sin una clave KMS propia (no significa sin cifrar) | Baja |
| Infraestructura | Apps de Studio en servicio cuya última actividad del usuario fue hace 7 días o más | Media |
| Arquitectura | Endpoints con una sola instancia y sin escalado automático | Media |
| Arquitectura | Endpoints cuya captura de datos se configuró y está desactivada | Baja |
| Desarrollo | Al menos 3 trabajos de entrenamiento fallidos, y la mitad o más de los terminados en los últimos 30 días, con 5 o más terminados | Media |

Un chequeo pasa solo cuando KUA leyó todo lo que necesita. Lee los detalles de los primeros 20 recursos de cada lista y deja de consultar a los 10 segundos; si falta algo, muestra lo que encontró y lista la fuente en **Sin revisar, o solo en parte**. Un hallazgo que no se pudo volver a revisar no se informa como corregido. KUA lee los 100 trabajos de entrenamiento más recientes: cuando hay más, pueden mostrar fallos repetidos, pero el chequeo nunca pasa.

**No evaluado:**

- **Endpoints sin invocaciones.** Necesita una métrica de CloudWatch, que se cobra, y KUA no la lee sin tu permiso.
- **Notebooks sin uso.** AWS informa su creación y su último cambio, no su último uso.
- **Apps de Studio con una fecha reciente.** SageMaker también mueve la [última actividad del usuario](https://docs.aws.amazon.com/sagemaker/latest/APIReference/API_DescribeApp.html) con sus chequeos de salud, así que una fecha reciente no prueba que alguien use la app.
- **Los privilegios de los roles de ejecución**, y **las GPU demasiado grandes para un modelo**, cuyo tamaño no se conoce.

KUA no cambia nada en SageMaker: cada hallazgo dice qué revisar.

## Aceptar o silenciar un hallazgo

Abre un hallazgo y elige:

- **Aceptar riesgo**: el equipo conoce el riesgo y se hace cargo (por ejemplo, un bastion SSH con IP pública detrás de una lista de IPs permitidas).
- **Silenciar**: el chequeo no aplica aquí (por ejemplo, un cluster de pruebas sin datos de producción).

Ambos requieren un **motivo** y aceptan un **vencimiento** opcional (30, 90, 180 o 365 días; los riesgos aceptados usan 90 por defecto). Se aplican a toda la regla o solo a los recursos que elijas, así un recurso nuevo que rompa la misma regla se sigue reportando.

Los hallazgos aceptados y silenciados:

- salen del puntaje: no cuentan ni como chequeos aprobados ni como fallidos;
- se listan aparte en **Aceptados y silenciados**, con el motivo, quién decidió y hasta cuándo, y un botón **Revocar**;
- vuelven como hallazgos cuando vence la aceptación. El resumen avisa de las aceptaciones que vencen en los próximos 7 días y de las que ya vencieron.

Cada decisión y revocación queda en el audit log (categoría *Advisor*) con su motivo. El autor es la cuenta KUA vinculada, o *local* si no hay una.

Las aceptaciones siguen a la cuenta o al cluster: una tomada para un perfil de AWS aplica en todas las regiones, y una para un contexto de Kubernetes en todos los namespaces. Las aceptaciones de una aplicación de KUApps viajan con ella en su KUAAppBundle (exportar, importar y sincronizar entre tus equipos).

## Decisiones del equipo

Con el plan **Team**, un owner o admin puede aceptar o silenciar un hallazgo **para todo el equipo**: marca *Decidir para el equipo* al aceptarlo. La decisión se aplica en el KUA de cada miembro que analiza la misma nube, se llame como se llame su perfil allí:

| Resumen | Se comparte por |
| --- | --- |
| AWS | La cuenta de AWS (vía STS `GetCallerIdentity`, una llamada gratuita) |
| GCP | El proyecto de GCP |
| Kubernetes | El servidor de la API del cluster |

Los miembros ven las decisiones del equipo marcadas como **Equipo**, con quién decidió y por qué; solo owners y admins pueden revocarlas. Cada decisión va firmada por el computador que la tomó y contrafirmada por la clave del equipo, y cada KUA verifica ambas firmas (con la clave del equipo que fijó) antes de aplicarla, así una decisión alterada en el camino se ignora. Las decisiones llegan a los demás computadores en menos de dos minutos. Al servicio de cuentas de KUA solo viajan la regla, el recurso elegido, el motivo y el vencimiento; las decisiones de producto de las aplicaciones de KUApps viajan con la aplicación, como antes.

## Evolución de la postura

El botón de gráfico junto al puntaje muestra la **evolución de la postura** de los últimos 90 días: el porcentaje de chequeos que pasan y la cantidad de hallazgos altos, de todas las categorías o de la seleccionada. Cada análisis suma un punto (los resultados idénticos dentro de una hora son un solo punto, así las actualizaciones automáticas no lo llenan); el historial se guarda un año, por perfil y región, proyecto, cluster y namespace, o aplicación.

## Alertas de postura

KUA compara cada análisis del Advisor con el anterior del mismo alcance y lista lo que cambió en la **campana** de la barra superior (Pro y Team):

- **Hallazgo nuevo**: un hallazgo alto o medio que antes no estaba.
- **Corregido**: un hallazgo que desapareció. Uno que salió porque se aceptó no cuenta como corregido.
- **La aceptación vence el…**: una aceptación que termina dentro de 7 días.
- **La aceptación venció**: el hallazgo volvió y cuenta de nuevo.

El primer análisis de un alcance es la base y no genera alertas. El mismo cambio alerta como mucho una vez al día, y las alertas se guardan 90 días. Al hacer clic en una se abre su resumen (el perfil de AWS o GCP, el resumen de Kubernetes o la aplicación de KUApps) y queda como leída.

Los hallazgos altos nuevos y las aceptaciones vencidas también generan una **notificación del sistema** (Windows, macOS, Linux). Se desactiva en **Ayuda y opciones → Opciones → Notificaciones de postura**; las alertas siguen en la campana. Las alertas comparan análisis que KUA ya hizo: nunca llaman por sí solas a un proveedor cloud.

## Advisor MySQL

**Databases → Resumen → Advisor** revisa una conexión MySQL o MariaDB con revisiones deterministas, cada una con su evidencia:

| Categoría | Revisiones |
| --- | --- |
| Índices | Índices redundantes (sus columnas son el comienzo de otro índice), índices sin uso en al menos una semana de servidor encendido |
| Tablas | Tablas InnoDB sin clave primaria, tablas en otro motor, espacio libre que dejaron los borrados, `AUTO_INCREMENT` cerca del máximo de su tipo |
| Configuración | Conexiones cerca de `max_connections`, slow query log apagado, `performance_schema` apagado, durabilidad relajada en una conexión de producción, tablas temporales en disco, fallos del buffer pool |
| Consultas | Sentencias que leen 100 filas o más por fila devuelta sin índice, sentencias que toman una quinta parte del tiempo o más, esperas por bloqueo de filas, joins sin índice |

Las revisiones de carga necesitan **Registrar la carga**, apagado en cada conexión hasta que lo actives. Desde entonces KUA toma una muestra de la conexión cada 5 minutos mientras está abierto, nunca cuando está cerrado. Cada muestra guarda los contadores del servidor, las sentencias normalizadas de `performance_schema` (valores reemplazados por `?`) y el tamaño de las tablas, y nunca lee una fila. Las muestras quedan 30 días en la base de datos local de KUA; **Borrar historia** las elimina. La ventana puede ser de 1 hora, 24 horas, 7 días o 30 días. Un reinicio del servidor hace que los contadores empiecen de nuevo, y el advisor lo indica.

El usuario de lectura necesita los permisos del nivel 1 (`PROCESS`, `SELECT` sobre `performance_schema`, `REFERENCES` sobre los esquemas). Sin `performance_schema` (apagado por defecto en MariaDB), se omiten las revisiones de sentencias y de uso de índices, y el advisor te dice por qué.

**Tendencias.** Desde cuatro días de muestras, KUA compara las últimas 24 horas con lo habitual, con estadística simple en este equipo:

- **Sentencias más lentas de lo habitual**: al menos el doble de su tiempo habitual a la misma hora, y más lentas que en el 95 % de su historia. Un proceso que es lento todas las noches no cuenta.
- **Sentencias que leen muchas más filas que antes**: dejaron de usar un índice o leen diez veces las filas por llamada. KUA no guarda valores, así que no puede hacerles `EXPLAIN`; ve el efecto de un plan que cambió.
- **Horas con carga inusual**: al menos tres veces las consultas habituales de esa hora de la semana (del día, hasta tener tres semanas).
- **Crecimiento**: desde siete días de tamaños, cada tabla proyectada a 30 y 90 días. MySQL no informa el espacio libre de su disco, así que compáralo tú.
- **Hora más tranquila**: la hora del día con menos carga entre las que KUA ha visto, para mantenimiento.

**De la sugerencia al cambio.** Los hallazgos pueden traer las sentencias que los corregirían: `CREATE INDEX` para un recorrido sobre una tabla con condiciones simples, `DROP INDEX`, `ANALYZE TABLE`, `OPTIMIZE TABLE` o `SET PERSIST`. En la app de escritorio, **Solicitar cambio** convierte una en solicitud y abre su confirmación con la sentencia exacta. Si cancelas, queda esperando en **Solicitudes**. Nada se ejecuta sin tu aprobación.

- La conexión necesita un usuario de escritura, y una de producción debe permitir DDL. `ANALYZE` necesita `SELECT` e `INSERT` sobre la tabla; `SET PERSIST` necesita `SYSTEM_VARIABLES_ADMIN`.
- Los índices se crean y se borran con `ALGORITHM=INPLACE` y `LOCK=NONE`: MySQL los rechaza antes que bloquear escrituras.
- `SET PERSIST` cubre `max_connections`, `innodb_buffer_pool_size` (como máximo el doble cada vez), `slow_query_log`, `long_query_time`, `tmp_table_size`, `max_heap_table_size`, `innodb_flush_log_at_trx_commit` y `sync_binlog`. KUA guarda el valor que tenía, para **Deshacer**.
- MariaDB y MySQL 5.7 no tienen `SET PERSIST`: KUA muestra el ajuste y lo cambias tú.

Revísalas antes: un índice puede servir a una consulta que el advisor no vio, y un ajuste del servidor afecta a todas las bases de datos de ese servidor. Los agentes de IA leen los mismos hallazgos con `database_advisor` y la carga con `database_workload` (nivel 1), solo de los esquemas que la conexión les permite usar.

## Advisor PostgreSQL

Para una conexión PostgreSQL, **Databases → Resumen → Advisor** corre sus propias revisiones sobre los catálogos y las estadísticas de la base. El usuario de lectura solo necesita `pg_monitor`. Para ver cuánto avanzó una secuencia, también necesita `USAGE` o `SELECT` sobre esa secuencia.

| Categoría | Revisiones |
| --- | --- |
| Índices | Índices B-tree redundantes, índices inválidos que dejó un `CREATE INDEX CONCURRENTLY` fallido, índices sin scans en al menos una semana de estadísticas (nunca los primarios, únicos o de restricciones) |
| Tablas | Tablas sin clave primaria, muchas filas muertas que `VACUUM` no ha recuperado, secuencias cerca de su máximo o del máximo de la columna que alimentan |
| Configuración | Autovacuum apagado (en el servidor o en una tabla), conexiones cerca de `max_connections`, sentencias lentas fuera del log, `pg_stat_statements` ausente, `fsync`, `synchronous_commit` o `full_page_writes` apagados en producción, tasa de aciertos de caché bajo 99%, sentencias que se desbordan a archivos temporales |
| Consultas | Tablas grandes leídas más con scans secuenciales que por índice, sentencias que se llevan un quinto del tiempo o más, deadlocks |
| Disponibilidad | IDs de transacción cerca de dar la vuelta (wraparound), reinicios del servidor |

**Registrar carga** funciona igual que en MySQL. Muestrea los contadores de la base (transacciones, bloques, archivos temporales, deadlocks), sus sesiones activas y, si `pg_stat_statements` está instalada, las sentencias que esa extensión normaliza (constantes reemplazadas por `$1`, `$2`…). Se dejan fuera las sentencias de utilidad, que podrían llevar valores. Las sugerencias como `DROP INDEX CONCURRENTLY`, `VACUUM (ANALYZE)` o `ALTER SYSTEM SET` son para que tú las revises; KUA no las ejecuta.

## Advisor SQL Server

En una conexión SQL Server, **Databases → Resumen → Advisor** lee los catálogos y las vistas de administración dinámica de la base. El usuario de lectura necesita `VIEW SERVER STATE` (o `VIEW DATABASE STATE` en Azure SQL Database) y `VIEW DEFINITION`; una revisión que no puede leer aparece con el motivo. El uso de índices y los índices faltantes que pide el optimizador se cuentan desde que arrancó el servidor, así que los índices sin uso esperan una semana encendido.

| Categoría | Revisiones |
| --- | --- |
| Índices | Índices faltantes que pidió el optimizador, con el `CREATE INDEX` para comparar con los existentes; índices nonclustered redundantes (nunca claves, filtrados ni con `INCLUDE`); índices no leídos en una semana encendido; índices deshabilitados; índices fragmentados de 1000 páginas o más |
| Tablas | Tablas sin clave primaria, estadísticas con un quinto de sus filas cambiadas, columnas identity cerca del máximo de su tipo |
| Configuración | `AUTO_SHRINK` o `AUTO_CLOSE` activados, `PAGE_VERIFY` distinto de `CHECKSUM`, estadísticas automáticas desactivadas, Query Store sin registrar, conexiones cerca del límite |
| Seguridad | El login `sa` habilitado (no en Azure SQL Database) |
| Disponibilidad | El log de transacciones al 80 % o más, con lo que impide reutilizarlo (`LOG_BACKUP` y otros) |
| Consultas | Sentencias que toman un quinto del tiempo, sentencias que se desbordan a tempdb, deadlocks, muchos full scans frente a búsquedas por índice |

**Registrar carga** toma los contadores de `sys.dm_os_performance_counters` (batch requests, compilaciones, full scans, búsquedas por índice, lecturas de páginas, esperas de bloqueo, deadlocks, transacciones), las sesiones y la caché de planes agrupada por query hash, con los literales cambiados por `?`. Las sentencias sobre `sys` e `INFORMATION_SCHEMA` quedan fuera. Sugerencias como `CREATE INDEX`, `ALTER INDEX … REBUILD` o `ALTER DATABASE … SET` son para que las revises; KUA no las ejecuta.

### Carga de Redis, Valkey y MongoDB

**Registrar carga** también está disponible en las conexiones Redis, Valkey y MongoDB. Cada 5 minutos KUA guarda sus contadores y nada más: ningún nombre de clave, valor, documento ni filtro.

- **Redis y Valkey:** la muestra sale de `INFO`. Guarda los comandos procesados, los aciertos y fallos de caché, los desalojos, las expiraciones, las conexiones recibidas y rechazadas, los clientes conectados y bloqueados, la memoria y el número de claves. También guarda las llamadas y el tiempo de cada comando por su nombre (`commandstats`). El usuario de lectura solo necesita `+info`. En Redis Cluster se leen todos los masters y se suman sus números. Un `CONFIG RESETSTAT` cuenta como reinicio, igual que un reinicio del servidor, así que ningún número queda negativo.
- **MongoDB:** la muestra sale de `serverStatus` y `top`. Guarda las operaciones por tipo, los documentos examinados y devueltos, las latencias, las conexiones y los clientes activos. También guarda las operaciones y el tiempo de cada `base.colección`. Los dos comandos necesitan el rol `clusterMonitor`. Sin `top` se siguen guardando los contadores, y el asesor dice por qué faltan las colecciones.

Con suficientes muestras en la ventana, el asesor añade estas revisiones:

- **Redis y Valkey:** claves desalojadas en la ventana, una tasa de aciertos bajo el 80% en al menos 1.000 búsquedas y comandos de más de 1 ms en promedio.
- **MongoDB:** 100 o más documentos examinados por cada uno devuelto, y una colección que se lleva la mitad del tiempo o más.
- **Ambos:** reinicios del servidor.

Los archivos SQLite y las tablas DynamoDB no registran carga. Un archivo SQLite no guarda estadísticas de sentencias, y las métricas de DynamoDB son de CloudWatch, que se cobran.

## Advisor de Docker

La sección **Advisor** de un host Docker revisa sus contenedores con lo que responde la API de Docker Engine: un inspect por contenedor (hasta 200) y las listas de imágenes y volúmenes. No lee nada más ni cambia nada.

- **Seguridad:** contenedores privilegiados, capacidades agregadas que alcanzan al host (`SYS_ADMIN`, `NET_ADMIN`, `SYS_PTRACE`…), el socket de Docker o una ruta sensible del host (`/`, `/etc`, `/root`, `/var/lib/docker`…) montados, namespaces de red, PID o IPC del host, puertos publicados en todas las interfaces, variables de entorno con nombre de credencial (por nombre; los valores nunca se guardan), credenciales pasadas en la línea de comandos (`--requirepass x`, `--password=x`), contenedores que corren como root.
- **Infraestructura:** contenedores no sanos, reinicios en bucle, terminados por memoria (OOM), terminados con error, contenedores en ejecución sin política de reinicio o sin límite de memoria, imágenes sin tag y el disco que ocupan, volúmenes que no usa ningún contenedor.
- **Arquitectura:** contenedores en ejecución en la red bridge por defecto.
- **Desarrollo:** tags de imagen flotantes (`:latest` o sin tag), contenedores en ejecución sin healthcheck, un motor anterior a la versión más antigua mantenida (Docker 26, Podman 4).

Los hallazgos se aceptan y silencian, quedan en el historial de postura y se programan como en los demás Advisors; el alcance es el host.

## Análisis programado

Debajo de los hallazgos, **Análisis programado** hace que KUA analice ese alcance por su cuenta, así el historial y las alertas de postura avanzan aunque nadie tenga el resumen abierto: cada 6, 12 o 24 horas en Pro, y también cada hora en Team. Un análisis programado llama a la misma ruta que el resumen, así sus resultados coinciden con un escaneo manual.

| Resumen | Qué lee cada análisis | Costo |
| --- | --- | --- |
| AWS | Las mismas APIs de control que el resumen | Gratis |
| GCP | Unas 20 lecturas del resumen | Las listas de Storage y Secret Manager tienen costo: alrededor de USD 0,001 al mes cada 6 horas |
| Kubernetes | El cluster | Gratis. Corre mientras ese contexto sea el activo en KUA; si no, espera |
| Docker | La API de Docker Engine del host | Gratis |
| KUApps | Datos que KUA ya tiene | Sin llamadas cloud |

El panel muestra el último análisis, el próximo, y por qué uno falló o está en espera. Cada cambio de una programación queda en el audit log.

## Webhooks de alertas (Slack y Teams)

Con los planes **Pro** y **Team**, las alertas de postura también pueden ir a un canal de Slack o Microsoft Teams: **Cuenta → Webhooks de alertas**.

- **Slack**: crea un *Incoming Webhook* (Apps → Incoming Webhooks) y pega su dirección `https://hooks.slack.com/…`.
- **Microsoft Teams**: en el canal, crea un Workflow con la plantilla *Publicar en un canal cuando se reciba una solicitud de webhook* y pega su dirección.

Cada webhook elige qué recibe (hallazgos altos y aceptaciones vencidas; altos y medios; o todo, incluidas las correcciones) y el idioma de los mensajes. Las alertas de un mismo análisis llegan en un solo mensaje. **Enviar prueba** comprueba el canal en el momento, y el último error se muestra bajo el webhook.

Los mensajes van directo desde este equipo a Slack o Teams, sin un servidor de KUA en el medio. Indican la regla, su severidad y el lugar (cluster, región, proyecto o aplicación), nunca nombres de recursos ni credenciales. La dirección del webhook es un secreto: se guarda en el llavero del sistema (en un archivo cifrado si no hay uno) y KUA solo la muestra enmascarada. Solo se aceptan direcciones de Slack y Teams por HTTPS.
