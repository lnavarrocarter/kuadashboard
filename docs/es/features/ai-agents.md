---
title: "Agentes de IA y servidor MCP para Kubernetes, AWS y GCP"
description: "Conecta Claude Code, Codex CLI, Claude Desktop, Cursor y otros agentes de IA a KUA con su servidor MCP local: hallazgos del Advisor, log intelligence y KUA Applications, con cambios solo después de que apruebas."
---

# Agentes IA

KUA ya encuentra problemas con chequeos deterministas: el **Advisor** de cada overview y la **inteligencia de logs** de los log groups de CloudWatch en caché. Estas dos funcionalidades le entregan esos hallazgos a un agente de código (Claude Code, Codex, ChatGPT, Cursor…) para que los corrija en tu código e infraestructura.

Ninguna de las dos usa IA dentro de KUA ni llama a un proveedor cloud: reutilizan datos que KUA ya tiene, así que no tienen costo.

## Briefs para agentes

El Advisor (overviews de AWS, GCP y Kubernetes, y la lente de producto de KUApps) y las recomendaciones de la inteligencia de logs tienen dos botones:

- **Copiar para agente IA**: copia un brief en Markdown al portapapeles.
- **Descargar brief (.md)**: guarda el mismo brief como archivo.

El brief es una tarea autocontenida, escrita en el idioma de la app:

| Sección | Contenido |
| --- | --- |
| Contexto | Proveedor, cuenta, perfil, región, proyecto, namespace, contexto de Kubernetes o log group |
| Tu tarea | Reglas de trabajo para el agente: verificar primero el estado actual, corregir por severidad y causa raíz, cambiar la infraestructura como código en vez de la consola, pedir confirmación antes de operaciones destructivas o con costo, nunca exponer secretos, terminar con un informe |
| Hallazgos / Recomendaciones | Severidad, regla, recursos afectados y documentación. Para logs: actividad, anomalías frente a los 7 días anteriores, firmas de error sanitizadas, datos sensibles encontrados, consultas de Logs Insights y ejemplos de código |
| Cómo verificar | Cómo confirmar la corrección en KUA y con la CLI del proveedor |

Pégalo en cualquier agente o chat. Funciona con cualquier modelo porque es Markdown simple.

## Servidor MCP

El servidor MCP de KUA permite que los agentes compatibles con el [Model Context Protocol](https://modelcontextprotocol.io) le pregunten directamente a KUA en vez de pegar briefs. Corre en tu equipo por stdio y lee la API de KUA, así que **KuaDashboard debe estar abierto**.

### Herramientas

Todas leen, excepto `apply_application_change`, que aplica un cambio de KUApps que aprobaste (ver Cambiar KUApps desde un agente).

| Herramienta | Qué devuelve |
| --- | --- |
| `list_profiles` | Perfiles de AWS, GCP y Vercel (id, nombre, proveedor). Cuando KUA no tiene perfiles de AWS o GCP, lista además los perfiles de la CLI de AWS (`~/.aws/config`) y las configuraciones de gcloud de este equipo como `local:<nombre>`. Nunca devuelve credenciales |
| `check_profile` | Comprobación de acceso de solo lectura para AWS, GCP, Vercel o un contexto Kubernetes. Informa conexión, permisos de lectura probados y un siguiente paso seguro; no devuelve credenciales ni errores crudos del proveedor |
| `aws_advisor` (Pro) | Hallazgos del Advisor de AWS para un perfil (caché de 15 min; `refresh` vuelve a analizar con APIs gratuitas) |
| `gcp_advisor` (Pro) | Hallazgos del Advisor de GCP del overview guardado; usa `refresh: true` para forzar un inventario y análisis nuevos. Indica si el snapshot es reciente, está en caché o vencido |
| `vercel_advisor` (Pro) | Hallazgos del Advisor de Vercel para la cuenta o el team de un perfil (caché de 15 min; `refresh` vuelve a analizar con lecturas gratuitas de la API de Vercel). Nunca lee los valores de las variables |
| `kubernetes_advisor` (Pro) | Hallazgos del Advisor de Kubernetes para el contexto actual (`namespace` opcional) |
| `list_log_groups` | Log groups de CloudWatch en la caché de KUA para un perfil |
| `log_intelligence` | Brief de un log group en caché: tasas de error, anomalías, errores parecidos, firmas, recomendaciones, consultas |
| `search_logs` | Errores recurrentes de los log groups en caché buscados por significado, en cualquier idioma (requiere el ML local activado en KUA); `provider: "kubernetes"` busca en los workloads de Kubernetes en caché, `provider: "docker"` con `host` en los contenedores Docker en caché |
| `list_kube_log_workloads` | Workloads de Kubernetes cuyos logs de pods guarda KUA para el contexto actual |
| `kube_log_intelligence` | Brief de un workload de Kubernetes en caché: tasas de error, anomalías, errores parecidos, recomendaciones, consultas |
| `list_docker_log_containers` (logs) | Contenedores de un host Docker cuyos logs KUA guarda en caché |
| `docker_log_intelligence` (logs) | Brief de un contenedor Docker en caché: tasas de error, anomalías, errores similares, recomendaciones, consultas |
| `list_kubernetes_contexts` | Contextos locales de Kubernetes (nombres de contexto y cluster; sin direcciones del API server ni credenciales) |
| `kubernetes_architecture` | Inventario en vivo y de solo lectura de workloads, Pods, Services, Ingresses, PVC/PV y Nodes, con salud y relaciones. Filtra por contexto, namespace, tipo y límite; omite valores de Secrets y mensajes de eventos |
| `cloud_resource_inventory` | Inventario en vivo de solo lectura para AWS, GCP o Vercel mediante un perfil seleccionado. Busca por texto, filtra por tipo y usa `nextCursor` para paginar el mismo snapshot de cinco minutos sin repetir el escaneo. AWS admite región y stacks de CloudFormation, verifica la cuenta con STS y acepta `scan_limit` (500 por defecto, hasta 5.000); la estimación indica el tope y si la fuente quedó truncada. Las consultas regionales AWS omiten la expansión lenta de políticas IAM (los previews de mapas conservan el análisis). No modifica recursos ni descarga código Lambda |
| `list_applications` | Aplicaciones de KUApps |
| `product_advisor` (Pro) | Hallazgos de producto de una aplicación de KUApps |
| `get_application` | Una KUA Application como la muestra KUApps: identidad, revisión, scopes con si este computador tiene un perfil verificado para cada uno (nunca el perfil), vistas de arquitectura, recursos contados por estado de señales, relaciones por estado y advertencias |
| `list_application_resources` | Sus recursos: identidad portable, scope del provider, fuentes, estado de señales (`current`, `stale`, `partial`, `no_data`, `disabled`, `error`, `no_connection`, `unsupported`) con la hora de los últimos datos, y relaciones. Filtros `state` y `provider`; como máximo 500 (100 por defecto), con `truncated` |
| `search_resources` | Lo que tiene una cuenta AWS, un proyecto GCP o un contexto Kubernetes, para asociarlo: por tipo, texto, ARN (AWS) o nombre completo (GCP). AWS: EC2, EBS, S3, DynamoDB, SQS, SNS, SES, Glue, Step Functions, load balancers y target groups, Route 53, CloudFront, RDS, API Gateway, EKS, ECS, EventBridge, Lambda. GCP: VMs, discos, GKE, Cloud SQL, buckets, Pub/Sub, Cloud Run, Functions, Firestore, Memorystore, Workflows, Scheduler, Tasks, BigQuery. Kubernetes: workloads, CronJobs, Jobs, Services, Ingresses, PVCs, PVs (con su volumen EBS o disco) y nodos (con su instancia). Cada item trae la entrada exacta `attach`. Solo List/Describe, sin costo |
| `recommend_application_resources` | Qué más pertenece a una aplicación, con evidencia y confianza: definiciones de Step Functions, entorno de Lambdas, target groups de load balancers, volúmenes de EC2 y, en Kubernetes, el clúster EKS, las instancias de los nodos y workload → PVC → PV → volumen. Los volúmenes liberados se marcan para revisar. No asocia nada |
| `preview_application_change` | Qué haría un cambio en una KUA Application, como un plan por aprobar |
| `apply_application_change` | Aplica un plan aprobado (requiere Permitir que agentes cambien KUApps) |
| `get_application_change` | El resultado de un plan, si se perdió la respuesta |
| `get_architecture_graph` | Una vista de arquitectura de la aplicación (por defecto la primera): nodos, nodos ocultos, relaciones con estado, confianza, decisión humana y tipos de evidencia. Es la vista guardada en su revisión, no una lectura en vivo |
| `list_database_connections` | Conexiones MySQL, MariaDB, PostgreSQL, SQL Server y Redis (id, nombre) con el nivel que permites a los agentes, si son de producción y los esquemas de los que pueden leer filas. No contacta ningún servidor |
| `describe_database` (nivel 1) | Esquemas y tablas con sus tamaños; con `schema`, sus columnas, índices y claves foráneas (`table` deja una tabla). Nunca filas |
| `database_health` (nivel 1) | Conexiones, procesos (nunca el texto de sus sentencias), esperas por bloqueos y las sentencias normalizadas más lentas |
| `list_redis_keys` (nivel 1) | Redis y Valkey: una página de nombres de claves con tipo, TTL y tamaño, con `SCAN` (nunca `KEYS`), nunca valores |
| `read_redis_value` (nivel 2) | Redis y Valkey: el valor de una clave, recortado a un tamaño, con claves y campos sensibles enmascarados |
| `database_advisor` (nivel 1) | Los hallazgos del advisor MySQL con su evidencia y las sentencias sugeridas (ver [Advisor MySQL](advisor.md#advisor-mysql)) |
| `database_workload` (nivel 1) | La carga que KUA registró mientras estaba abierto: carga, conexiones y las sentencias normalizadas que más cuestan |
| `explain_query` (nivel 2) | El plan de un SELECT, como la tabla clásica de EXPLAIN |
| `run_read_query` (nivel 2) | Un SELECT, SHOW, DESCRIBE o EXPLAIN revisado: solo lectura, límites de filas y tamaño, columnas sensibles enmascaradas |
| `preview_database_change` (nivel 3) | Propone un cambio: KUA lo ensaya, lo deshace y espera a que lo apruebes en la app de escritorio |
| `get_database_change` | El estado de un cambio propuesto: pendiente, aplicado, abortado, fallido, rechazado, vencido, cancelado (se eliminó su conexión) o desconocido |
| `list_docker_hosts` | Hosts Docker y Podman (id, nombre, transporte) con lo que permites a los agentes: `off`, `inventory` (por defecto), `logs` o `actions`, cada uno incluye los anteriores. Nunca credenciales |
| `docker_inventory` (inventory) | El motor y los totales de un host, sus contenedores, proyectos Compose, imágenes, volúmenes o redes (`section`, `filter`) |
| `docker_container` (inventory, logs) | La configuración de un contenedor con los valores sensibles del entorno ocultos; con `logs: true` y un host que permita logs, sus últimas líneas de log y una muestra de estadísticas |
| `docker_advisor` (Pro, inventory) | Hallazgos del Advisor de Docker de un host (mira [Advisor de Docker](advisor.md#advisor-de-docker)), caché de 5 min |
| `request_docker_action` (Pro, actions) | Solicita iniciar, detener, reiniciar o eliminar un contenedor, o una limpieza de contenedores detenidos, imágenes sin tag y volúmenes sin uso, con un motivo. Nada corre: la apruebas o rechazas en la app de escritorio (mira [Hosts Docker](docker.md#solicitudes-de-agentes-de-ia)) |
| `get_docker_action` | El estado de una acción solicitada: pendiente, aplicada, parcial (una limpieza omitió elementos que volvieron a usarse), fallida, rechazada, vencida o cancelada; sin id, las solicitudes del host |

Las herramientas del Advisor y de logs aceptan `format` (`markdown` por defecto, o `json` para los datos crudos) y `lang` (`en` o `es`). `profile` acepta el id o el nombre de un perfil de KUA, o el nombre de un perfil de la CLI de AWS o de una configuración de gcloud de este equipo (por ejemplo `prod`), así el agente puede trabajar antes de agregar el perfil a KUA. Se puede omitir cuando hay un solo perfil de ese proveedor.

### Apagar los agentes

**Acceso de agentes de IA (MCP)** enciende o apaga los agentes en este equipo, desde el icono de KUA en la bandeja o **Conectar un agente IA**. Está encendido por defecto. Apagado, KUA rechaza toda petición del servidor MCP (`AGENTS_DISABLED`, salvo el descubrimiento por `/api/health`) y el agente te dice dónde volver a encenderlo. El interruptor se guarda en este equipo y un agente no puede cambiarlo. El panel de la bandeja también muestra cuándo llegó la última petición de un agente.

### Lo que solo hace la app de escritorio

La API local de KUA no tiene inicio de sesión: cualquier programa que corre como tú en este equipo puede llamarla. Por eso las acciones que amplían lo que pueden hacer los agentes, o que entregan secretos, solo las hace la app de escritorio de KUA:

- encender **Acceso de agentes de IA (MCP)**, o dejar que los agentes cambien KUApps;
- ampliar lo que pueden hacer los agentes en una conexión MySQL: un nivel más alto, **DDL en producción**, más esquemas o todos, menos columnas enmascaradas, pasar de producción a otro entorno, o cambiar el host, los usuarios, las contraseñas o el TLS de una conexión que los agentes pueden usar. Vale para el formulario de conexión, las importaciones de `.env` y las importaciones desde secretos de AWS o GCP;
- ampliar lo que los agentes pueden hacer en un host Docker (de nada a inventario, a logs, a solicitar acciones), y ejecutar o aprobar una acción de Docker;
- exportar un perfil con sus secretos;
- deshacer un cambio de MySQL.

La app de escritorio crea un token aleatorio nuevo cada vez que arranca. Se lo entrega a su propia ventana y al servidor de KUA por el canal de procesos de Electron, nunca en el entorno, donde otros programas podrían leerlo. Sin él (la versión de navegador, `curl`, un agente con una terminal) estas acciones responden `DESKTOP_REQUIRED`. Bajar siempre está permitido: apagar los agentes, un nivel más bajo, menos esquemas, más columnas enmascaradas.

Lo que el token detiene y lo que no: detiene a un agente que llega a KUA solo por MCP o HTTP, y a cualquier programa que llame a la API sin la app de escritorio. Un programa que puede ejecutar cualquier código como tú todavía puede iniciar su propia copia del servidor de KUA sobre tus datos, o leer tus archivos, igual que tú. Nada en KUA lo impide; lo impiden las cuentas de tu sistema operativo. Subir el nivel de una conexión también acepta su configuración de ese momento, incluso la que cambió mientras estaba en nivel 0: revísala en el formulario antes de subirlo.

### Plugins desactivados

Las herramientas de un proveedor cuyo plugin está desactivado en **Plugins/Conexiones** (hoy Vercel, Databases y Docker) no se ofrecen a los agentes: `vercel_advisor` y las herramientas MySQL salen de la lista de herramientas y `vercel` sale de las opciones de proveedor de `list_profiles` y `cloud_resource_inventory`. Llamarlas de todos modos responde `PLUGIN_DISABLED` con dónde activar el plugin. Si KUA no puede decir qué plugins están activos, se ofrece la lista completa, como antes.

### Leer MySQL desde un agente

Cada conexión MySQL tiene un nivel para agentes, que se elige en la pestaña **Agentes de IA** del diálogo de conexión o en **Databases → Resumen**, y viene apagado (0). Solo tú lo cambias; a un agente que necesita más se le rechaza con el nivel que le falta y se le pide no reintentar hasta que lo subas.

| Nivel | El agente puede | Plan |
| --- | --- | --- |
| 0 · Apagado | Nada | Todos |
| 1 · Estructura | `describe_database`, `database_health`, `database_advisor`, `database_workload`: sin valores | Todos, Free incluido |
| 2 · Lectura | Además `explain_query` y `run_read_query` | Pro y Team |
| 3 · Pedir escrituras | Además `preview_database_change`: cambios que apruebas en KUA (ver [Proponer cambios en MySQL](#proponer-cambios-en-mysql)) | Pro y Team |

**Planes.** En Free, los agentes trabajan en nivel 1 en todas las conexiones: ven la estructura, la salud, el asesor y la carga registrada, nunca valores. Una conexión configurada en 2 o 3 conserva ese valor, y `list_database_connections` le dice al agente que está limitado a 1 (`agentLevelLimit`). Leer filas, `EXPLAIN` y pedir cambios responden `PLAN_REQUIRED`, y al agente se le pide avisarte en vez de reintentar. Tú lees y editas filas en el [visor de datos](../guide/credentials.md#visor-de-datos) y el editor SQL en todos los planes. Las demás herramientas de agentes siguen necesitando Pro o Team.

Una lectura pasa por varias capas, para que ninguna tenga que ser perfecta:

1. **El usuario de MySQL.** Sus permisos son el límite real. Para el nivel 1 necesita `REFERENCES` sobre un esquema; para el nivel 2, `SELECT` sobre lo que pueden leer los agentes. No concedas `EXECUTE` sobre funciones que corren como un definer con más permisos: una transacción de solo lectura no frena `SET GLOBAL` ni las tablas temporales.
2. **La sesión.** KUA abre una transacción `READ ONLY` con un límite de 10 segundos y la cierra después de cada llamada, así que una función que escribe falla. El driver rechaza varias sentencias.
3. **La sentencia.** KUA acepta solo `SELECT`, `WITH … SELECT`, `SHOW`, `DESCRIBE` y `EXPLAIN`, una por llamada. Rechaza los comentarios de bloque (MySQL ejecuta `/*! … */` y `/*+ … */` como código), `INTO`, `LOAD_FILE`, `SLEEP`, `BENCHMARK`, `GET_LOCK`, `FOR UPDATE`/`FOR SHARE`, secuencias, escrituras, las sentencias de otras sesiones (`PROCESSLIST`, `SHOW ENGINE`, `SHOW PROFILE`) y los esquemas `performance_schema`, `sys` y `mysql`. El `sql_mode` de la sesión se fija para que MySQL lea comillas y barras invertidas igual que el revisor de KUA.
4. **La respuesta.** Como máximo 500 filas (100 por defecto; KUA escribe el `LIMIT` que aplica el servidor) y unos 256 KiB. Las columnas cuyo nombre parece sensible (email, password, token, rut, tarjeta, teléfono, dirección, fecha de nacimiento…) llegan como `[masked]`, más las partes de nombre que agregues en **Más columnas a enmascarar**. Con **Esquemas de los que los agentes pueden leer filas**, se rechaza una sentencia que nombra otro esquema (cada tabla se escribe con su esquema, porque no hay uno seleccionado). Un error del servidor que podría llevar un valor, como un error de `EXTRACTVALUE`, vuelve solo con su código.

**PostgreSQL en nivel 2.** `run_read_query` y `explain_query` funcionan con conexiones PostgreSQL, con sus propias comprobaciones. Son la guarda del editor SQL, que conoce los strings de PostgreSQL (`E''`, `$tag$`) y los comentarios anidados, más tres capas para agentes:
- Un esquema escrito antes de un punto que no está en **Esquemas que pueden leer los agentes** se rechaza antes de ejecutar nada. Los nombres sin esquema se resuelven solo en esos esquemas (el `search_path` de la transacción).
- Cada columna de la respuesta se rastrea hasta su tabla por OID. Una columna de un esquema fuera de la lista, o de `pg_catalog` o `information_schema`, rechaza toda la respuesta. Las columnas sensibles se enmascaran por su propio nombre y por el de la columna de la que vienen, así que un alias no las desenmascara.
- Los `SELECT` se leen con un cursor, así que el servidor se detiene después de las filas pedidas.

Una transacción de solo lectura no detiene todas las funciones con efectos, así que `pg_terminate_backend`, `pg_cancel_backend`, `pg_sleep`, los advisory locks, `pg_read_*`, `dblink`, `set_config` y `nextval` se rechazan por nombre. Una vista en un esquema permitido sigue leyendo lo que su dueño escribió que lea.

**PostgreSQL en nivel 3.** `preview_database_change` acepta un `INSERT`, `UPDATE` o `DELETE` sobre una tabla PostgreSQL, con la misma aprobación que MySQL: la solicitud espera en **Requests** hasta que una persona la aprueba en la app de escritorio. La escritura es la del editor SQL:
- La tabla necesita una clave primaria o única, y el cambio toca como máximo 500 filas.
- Sus filas se bloquean y se leen completas primero.
- No puede cambiar una columna de la clave, y se rechazan `RETURNING`, `ON CONFLICT` y el DDL.

Además, para los agentes:
- La tabla se escribe con su esquema.
- Cada esquema que nombra la sentencia, y cada esquema al que llega una clave foránea en cascada, debe estar en **Schemas agents may read**.
- Se rechazan las subconsultas. El usuario de lectura debe poder leer la tabla con el mismo `WHERE`, así un cambio nunca lee lo que una lectura de nivel 2 no podría.

El ensayo corre con el usuario de escritura en una transacción que se revierte, con triggers y cascadas incluidos, y muestra hasta 5 filas antes y después, enmascaradas. Al aprobar se revisa la sentencia otra vez. Se aborta si las filas cambiaron desde el ensayo, si un `UPDATE` daría otros valores o si toca otra cantidad de filas. Los cambios aplicados guardan cómo deshacerse, sellado como en el visor de datos. Deshacer es una nueva solicitud, y se aborta si esas filas se escribieron otra vez desde entonces.

**Redis y Valkey en niveles 1 a 3.** Las conexiones Redis y Valkey ofrecen todos los niveles. Una conexión puede ser un servidor o un maestro detrás de Sentinel: el diálogo de conexión pide el host y puerto del primer sentinel, más sentinels, el nombre del maestro y el usuario y contraseña propios de los sentinels. KUA pregunta a los sentinels dónde está el maestro y se conecta a él. Una conexión también puede ser un Redis Cluster: el diálogo pide un nodo y, si quieres, más. KUA les pregunta por los maestros y sus slots, lee cada maestro para el resumen, la salud y el advisor (los chequeos de memoria miran el maestro más lleno), recorre las claves maestro por maestro y envía cada lectura de valor y cada cambio aprobado al maestro dueño de la clave. Un cluster solo tiene la base 0. Las conexiones Sentinel y Cluster todavía no pueden usar túnel SSH ni proxy.

**SQL Server en niveles 1 a 3.** Una conexión SQL Server (motor `mssql`: SQL Server, Azure SQL, RDS o Cloud SQL para SQL Server) funciona como PostgreSQL. En nivel 1 los agentes ven su estructura, salud, asesor y carga registrada, nunca valores. En nivel 2, `run_read_query` acepta un `SELECT` o `WITH … SELECT` con revisiones T-SQL: sin `SELECT INTO`, `EXEC`, `OPENROWSET`, `OPENQUERY`, procedimientos `xp_` o `sp_`, hints de bloqueo, `WAITFOR`, `NEXT VALUE FOR`, variables ni tablas temporales. Corre en una transacción que KUA revierte, con `SET ROWCOUNT`. Se rechazan los nombres de tres partes (otra base), `sys` e `INFORMATION_SCHEMA`, y cualquier columna cuyo origen real, según `sys.dm_exec_describe_first_result_set`, esté fuera de los esquemas que la conexión deja leer a los agentes. Las columnas sensibles se enmascaran por su nombre y el de su origen. `explain_query` devuelve el plan estimado de `SHOWPLAN_TEXT`, una línea por operador, sin ejecutar la consulta. En nivel 3, `preview_database_change` acepta un `INSERT`, `UPDATE` o `DELETE` sobre una tabla con clave nombrada `esquema.tabla`, sin subconsultas, `TOP`, `OUTPUT`, hints de tabla ni `MERGE`. KUA bloquea sus filas con `UPDLOCK, HOLDLOCK` y lo ensaya con el usuario de escritura, triggers y cascadas incluidos. La solicitud lista esos triggers y rechaza una cascada hacia un esquema que los agentes no pueden usar. Tú lo apruebas en **Requests** y puedes deshacerlo.

**RDS y Aurora: importación e inicio de sesión con IAM.** **Importar desde AWS**, en el diálogo de conexión, lista las instancias RDS y los clústeres Aurora o DocumentDB que un perfil de AWS ve en una región. Usa `DescribeDBInstances` y `DescribeDBClusters`, que AWS no cobra. Al elegir una, se rellenan el motor, el host, el puerto, la base, el nombre, el grupo (`AWS/<perfil>/<región>`) y TLS; no se crea nada en AWS, y la persona sigue eligiendo el usuario. A los miembros de Aurora se llega por el endpoint de su clúster. Las conexiones MySQL, MariaDB y PostgreSQL pueden iniciar sesión con **AWS IAM** (`DB_AUTH=aws-iam`, `DB_AWS_PROFILE` y `DB_AWS_REGION` opcional). En vez de una contraseña guardada, KUA firma con el perfil un token de 15 minutos por sesión, localmente y sin costo, y lo guarda 10 minutos. El token viaja como contraseña, así que TLS no puede estar apagado; el usuario de escritura entra igual. Si el servidor rechaza el token, el error dice que el perfil necesita `rds-db:connect` sobre ese usuario y cómo preparar el usuario para IAM. Los certificados de RDS, Aurora y DocumentDB los firman las CA propias de Amazon: KUA verifica esos nombres de host con el bundle global de Amazon (`lib/databases/certs/rds-global-bundle.pem`) salvo que la conexión traiga su propia CA; las regiones de China y GovCloud necesitan pegar su propio bundle como CA. A una base privada se llega por túnel SSH o por **AWS Systems Manager** (`DB_TRANSPORT=ssm`, `DB_SSM_TARGET`): KUA inicia una sesión de reenvío de puertos de Session Manager (`AWS-StartPortForwardingSessionToRemoteHost`) a través de una instancia con el agente SSM, con el perfil de AWS de la conexión (el mismo que firma los tokens IAM), y entrega el canal de datos al `session-manager-plugin` de AWS, que debe estar instalado. El plugin escucha en 127.0.0.1 mientras se usa la conexión y la sesión termina tras un minuto sin uso; TLS y los tokens IAM siguen usando el nombre de host propio de la base. El perfil necesita `ssm:StartSession` sobre la instancia y el documento; Session Manager no cobra por sesión. **Cloud SQL:** **Importar desde GCP** lista las instancias de Cloud SQL del proyecto de un perfil de GCP (cuenta de servicio guardada o configuración local de gcloud) con `sqladmin instances.list`, que Google no cobra, y rellena la dirección (IP pública, si no la privada), el puerto, el nombre, el grupo (`GCP/<proyecto>/<región>`) y la CA propia de la instancia. Su certificado nombra la instancia y no la dirección, así que TLS queda en `verify-ca`. Las conexiones MySQL y PostgreSQL pueden iniciar sesión con **GCP IAM** (`DB_AUTH=gcp-iam`, `DB_GCP_PROFILE`): el token de acceso OAuth del perfil es la contraseña de un usuario IAM de la base (la cuenta debe estar agregada a la instancia y tener `roles/cloudsql.instanceUser`; el usuario de una cuenta de servicio omite `.gserviceaccount.com`), siempre sobre TLS. **Cachés gestionadas:** en una conexión Redis, Importar desde AWS lista los replication groups y las cachés serverless de ElastiCache (Redis OSS y Valkey) y los clústeres de MemoryDB, e Importar desde GCP lista las instancias de Memorystore for Redis, con llamadas Describe y list gratuitas; un servicio que el perfil no puede listar (MemoryDB no está en todas las regiones) se omite sin ocultar los demás. Al elegir una, se rellenan el endpoint (el de configuración en modo cluster), el puerto, el modo cluster, el grupo y TLS; la IP privada de Memorystore se verifica contra la CA propia de la instancia (`verify-ca`). KUA nunca lee un token AUTH ni una contraseña: el diálogo dice si hay que escribir un token AUTH o un usuario ACL. **Cloud SQL Auth Proxy:** una conexión MySQL o PostgreSQL puede llegar a Cloud SQL a través del proxy de Google (`DB_TRANSPORT=cloudsql-proxy`, `DB_CLOUDSQL_INSTANCE` = el nombre de conexión, `DB_GCP_PROFILE` y `DB_CLOUDSQL_PRIVATE_IP` opcional) sin redes autorizadas, certificado de cliente ni CA. KUA ejecuta `cloud-sql-proxy` v2 (listado en Herramientas del sistema) en 127.0.0.1 solo mientras se usa la conexión, le pasa el token de acceso del perfil en su entorno (nunca en sus argumentos) y lo reinicia con un token nuevo tras 45 minutos; el proxy cifra el tramo, así que el enlace local va en claro. Con inicio de sesión GCP IAM el proxy inicia sesión por KUA (`--auto-iam-authn`) y no se envía contraseña. El perfil necesita `roles/cloudsql.client`. El inicio de sesión con IAM en ElastiCache llega en una etapa posterior de #551.

**ElastiCache y MemoryDB: inicio de sesión con IAM.** Una conexión Redis o Valkey a ElastiCache (por nodos o serverless) o a MemoryDB puede iniciar sesión con **AWS IAM** en vez de una contraseña. Usa `DB_AUTH=aws-iam` con `DB_AWS_PROFILE`, un `DB_AWS_REGION` opcional, y `DB_CACHE_NAME` y `DB_CACHE_KIND`: el nombre del grupo de replicación, de la caché serverless o del clúster, y su tipo (`elasticache`, `serverless` o `memorydb`).

En cada sesión KUA firma con ese perfil un token de 15 minutos y lo reutiliza durante 10. El token es una solicitud `connect` prefirmada con SigV4, firmada en este equipo sin costo, y nunca se guarda. TLS sigue activo.

El usuario debe tener IAM habilitado y estar en el grupo de usuarios de la caché, con el mismo id y nombre de usuario. El perfil necesita `elasticache:Connect` (o `memorydb:Connect`) sobre la caché y sobre el usuario. Si se rechaza el inicio de sesión, el error lo dice.

Al importar una caché desde AWS se rellenan el nombre, el tipo, el perfil y la región. Los cambios aprobados inician sesión como el usuario de escritura, con su propio token. Sentinel no admite IAM, porque ElastiCache no tiene Sentinel.

**Enlace con KUApps:** una conexión importada desde AWS o GCP recuerda el recurso del que vino (`DB_CLOUD_RESOURCE`: el ARN de la instancia RDS, del clúster Aurora y sus instancias, de la caché ElastiCache o MemoryDB, o la clave de Cloud SQL `projects/<proyecto>/instances/<nombre>`). El inspector de recursos de una aplicación de KUApps que contiene ese recurso ofrece **Abrir en Databases**, que abre la conexión. El diálogo muestra el enlace y permite quitarlo; no cambia nada más en la conexión ni en la aplicación. Los agentes nunca importan: la ruta solo responde al diálogo de la persona.

**MongoDB, Atlas y DocumentDB en niveles 1 a 3.** Las conexiones MongoDB (motor `mongo`) ofrecen todos los niveles: estructura en el 1, documentos en el 2 y cambios aprobados en el 3. Una conexión es un host, un replica set (más hosts y su nombre) o un nombre `mongodb+srv`; el usuario se autentica contra `admin` salvo que la conexión nombre otra base. Con túnel SSH o proxy, una conexión llega directo a un host. En nivel 1 los agentes ven:

- **Resumen:** el servidor (MongoDB, Atlas o DocumentDB, versión, standalone, replica set o sharded), conexiones, memoria, la caché de WiredTiger, contadores de operaciones, los miembros del replica set con su retraso y las bases con su tamaño.
- **Estructura** (`describe_database` con el nombre de una base): los documentos, tamaños e índices de cada colección, con cuántas veces se usó cada índice desde que arrancó el servidor, y las rutas de campos y tipos de 20 documentos de muestra de las 30 colecciones más grandes. El servidor convierte cada documento de muestra en sus nombres de campo y tipos (`$sample` y `$project`), así que ningún valor sale de él.
- **Salud:** las operaciones en curso (tipo, colección, duración, plan, nunca su comando) y, donde el profiler está activo, sus entradas lentas con los nombres de campo de su filtro, nunca los valores. Las lecturas de KUA quedan fuera.
- **Advisor:** índices sin uso y redundantes, colecciones grandes solo con el índice `_id`, consultas `COLLSCAN`, filtros frecuentes sin un índice que empiece por sus campos, consultas que examinan muchos más documentos de los que devuelven, operaciones largas, conexiones cerca del límite, caché sucia, operaciones en cola, miembros del replica set caídos o atrasados y una base de producción en un solo servidor. Los chequeos de consultas necesitan el profiler activo (`db.setProfilingLevel(1, { slowms: 100 })`); sin él lo dicen.
- **Documentos (nivel 2, Pro o Team):** `find_documents` lee una colección con filtro, proyección, orden, salto y límite (como mucho 100), o un pipeline de etapas de solo lectura, en Extended JSON relajado, cortado a unos 256 KiB. Los campos cuyo nombre parece sensible (password, token, email…, más los nombres que el usuario agregue en la conexión) salen como `[masked]`. Como en MySQL, los agentes pueden filtrar y ordenar por ellos (un filtro igual dice si un valor coincide), pero no copiarlos con otro nombre, como `{ $project: { x: '$password' } }` o un `$group` sobre ellos, porque la copia saldría sin máscara. Se rechazan las bases admin, config y local, las colecciones `system.*` y las bases fuera de la lista de la conexión. Cada lectura se detiene a los 10 segundos y queda en el registro de auditoría.
- **Cambios (nivel 3, Pro o Team):** `preview_database_change` acepta un `insertOne("db", "colección", {…})`, `updateOne("db", "colección", {"_id": …}, {"$set": {…}, "$unset": {…}, "$inc": {…}})` o `deleteOne("db", "colección", {"_id": …})`, en Extended JSON. Las actualizaciones solo aceptan esos tres operadores, sin upsert y sin cambiar el `_id`. KUA agrega un `_id` ObjectId a un insert que no lo trae, para que el texto aprobado nombre el documento exacto. El usuario de escritura de la conexión (dale `readWrite` sobre las bases que los agentes pueden cambiar, y nada más) lee el documento, y la solicitud lo muestra antes y como KUA espera que quede, con los campos sensibles enmascarados. La persona lo aprueba en la app de escritorio (Databases → Solicitudes). La escritura solo coincide con el documento exacto que se mostró (`$expr` sobre `$$ROOT`), así que un documento escrito entretanto aborta el cambio y no se escribe nada. Cada cambio aplicado guarda el documento antes y después en el almacén sellado de deshacer (hasta 1 MiB) y se puede deshacer, salvo que el documento se haya vuelto a escribir.

KUA rechaza escrituras, `$out`, `$merge`, `$lookup`, JavaScript (`$where`, `$function`, `$accumulator`) y comandos de administración antes de enviarlos. Un usuario con `clusterMonitor` y `read` sobre las bases (o `readAnyDatabase`) lee todo el nivel 1:

```js
db.getSiblingDB('admin').createUser({ user: 'kua_ro', pwd: '…', roles: ['clusterMonitor', 'readAnyDatabase'] })
```

**Archivos SQLite en niveles 1 a 3.** Una conexión SQLite (motor `sqlite`) es un archivo de base de datos en este equipo, elegido con el selector de archivos de la app de escritorio o escrito como ruta absoluta; no tiene servidor, usuario, TLS ni túnel. KUA lo abre en solo lectura en un proceso aparte: nada cambia el archivo, su journal o su WAL; un archivo que otro programa está escribiendo se lee como quedó en su último commit, y una sentencia que pasa el tiempo límite termina con ese proceso. KUA comprueba por la cabecera que el archivo sea SQLite y nunca abre sus propias bases (`KUA_DATA_DIR` o `~/.kuadashboard`). Los agentes llegan a todos los niveles. En nivel 3 (Pro o Team), `preview_database_change` acepta un INSERT, UPDATE o DELETE sobre una tabla con clave de `main`, como en PostgreSQL: sin subconsultas, sin `INSERT OR …`, hasta 500 filas. El escritor lo ensaya en una transacción que se revierte, triggers incluidos, y la solicitud muestra esos triggers y las claves foráneas que se propagan en cascada desde la tabla. La persona lo aprueba en la app de escritorio, en Solicitudes. KUA copia el archivo antes de aplicar el cambio o su deshacer, y el cambio se cancela si las filas cambiaron entretanto. Solo una conexión que permite cambios en su archivo puede aplicarlo; si no, la solicitud muestra las filas que tocaría, contadas por el lector. La persona puede cambiar el archivo desde el visor de datos y el editor SQL cuando su conexión permite cambios (desactivado por defecto): cada cambio se revisa como en los otros motores, se ejecuta en un proceso aparte con permiso de escritura dentro de `BEGIN IMMEDIATE` y se puede deshacer; antes de aplicarlo, KUA copia el archivo con `VACUUM INTO` a `sqlite-backups` en su carpeta de datos y guarda las últimas cinco copias de cada archivo (los archivos de más de 2 GiB se cambian sin copia, y la respuesta lo dice). El editor SQL además rechaza `ATTACH`, `PRAGMA`, `INSERT OR …`, upserts y funciones de archivos como `readfile`. En nivel 2 (Pro o Team), `run_read_query` ejecuta una sentencia que lee filas (SELECT, WITH … SELECT, un PRAGMA de solo lectura) y `explain_query` muestra el plan de SQLite. Lo que se ejecuta lo decide el lector, no un parser: rechaza toda sentencia que SQLite no informe como de solo lectura, y varias sentencias a la vez. Las respuestas se cortan en el límite de filas y en unos 256 KiB, y se enmascaran las columnas cuyo nombre, o la columna de tabla de la que vienen, parece sensible, alias incluidos. En nivel 1 los agentes ven:

- **Estructura** (`describe_database` con schema `main`): tablas y vistas, columnas con sus claves, índices (los parciales con su condición) y claves foráneas. El conteo de filas sale de las estadísticas de `ANALYZE` cuando el archivo las tiene; KUA nunca cuenta filas.
- **Salud:** tamaño del archivo, páginas, páginas libres, modo de journal, tamaño del WAL, auto vacuum y codificación.
- **Advisor:** claves foráneas sin índice en las columnas de la hija, índices redundantes, tablas sin clave primaria, páginas libres sobre un cuarto del archivo, un WAL más grande que el archivo y falta de estadísticas de `ANALYZE`.

En la app de escritorio la persona además recorre filas en el visor de datos y ejecuta `SELECT`, `WITH`, `VALUES` y `EXPLAIN` en el editor SQL; KUA comprueba que cada sentencia lea filas y no cambie nada antes de ejecutarla.

**Bases Firestore en niveles 1 a 3.** Una conexión Firestore (motor `firestore`) muestra una base Firestore de un perfil GCP que KUA ya tiene: uno guardado en Perfiles, o `local:<configuración>` de gcloud. El proyecto es el del perfil, salvo que la conexión nombre otro, y la base es `(default)`, salvo que nombre otra. No pide credenciales nuevas ni usa túnel. Para trabajo local también se conecta al emulador de Firestore en este equipo (`localhost:<puerto>`, con un id de proyecto), que no necesita perfil. En el nivel 1 KUA nunca lee un documento. En el nivel 1 los agentes ven:

- **Estructura** (`describe_database`): sin `schema`, la configuración de la base (tipo, ubicación, edición, recuperación a un punto en el tiempo, protección contra borrado), sus colecciones raíz, sus índices compuestos (campos, alcance y estado) y sus políticas TTL. Con `schema` igual al id de una colección, los índices y las políticas TTL de ese grupo de colecciones.
- **Salud:** la configuración y los índices compuestos que no están listos.
- **Asesor:** recuperación a un punto en el tiempo apagada, bases de producción sin protección contra borrado, índices que necesitan reparación o siguen en construcción, índices redundantes, el límite de índices compuestos (200 sin facturación, 1.000 con ella) y políticas TTL que necesitan reparación. El uso y el costo de las consultas necesitan Cloud Monitoring o Query Insights, que el asesor no lee.

**Costo:** la configuración, los índices y las políticas TTL salen de la Admin API, que la tarifa de Google no lista como facturable. Las colecciones raíz salen de `listCollectionIds`, que Firestore cobra como una lectura de documento por página de hasta 300 colecciones: $0,03 por 100.000 lecturas en us-central1, así que unos $0,0000003 por cada lectura del resumen. Cada respuesta lleva las lecturas que hizo y su costo. El rol Cloud Datastore Viewer (`roles/datastore.viewer`) cubre todas las lecturas del nivel 1. Ese rol también puede leer documentos; KUA no lo hace en el nivel 1. El emulador no cuesta nada y no tiene Admin API, así que solo muestra colecciones.

**Nivel 2 (Pro o Team): documentos.** `read_firestore_documents` lee documentos. KUA arma cada petición a partir de unos pocos campos revisados:

- `get`: un documento por su ruta, también anidada (`users/u1/notes/n1`);
- `query`: documentos de una colección, o de todas las colecciones con ese id (`group`), con filtros `where` (`==`, `!=`, `<`, `<=`, `>`, `>=`, `array-contains`, `in`, `not-in`, `array-contains-any`), `orderBy`, `select` y `limit` (20 por defecto, como mucho 100); un `cursor` sellado lee la página siguiente;
- `count`: cuántos documentos coinciden, sin leerlos;
- `collections`: las subcolecciones de un documento.

Los campos cuyo nombre parece sensible vuelven como `[masked]`, también los anidados, igual que los nombres de los campos enmascarados de la conexión. **Google cobra estas lecturas:** una lectura de documento por cada documento devuelto, y una por cada consulta que no devuelve nada; un conteo cuesta una lectura por cada 1.000 entradas de índice, y listar subcolecciones una por página. Son $0,03 por 100.000 lecturas en us-central1. Cada respuesta y el registro de auditoría llevan las lecturas y su costo.

**Nivel 3 (Pro o Team): cambios de documentos aprobados.** `preview_database_change` acepta tres instrucciones:

- `createDocument("orders/o9", {…})` añade un documento nuevo y nunca sobrescribe uno existente;
- `updateDocument("orders/o1", {"set": {…}, "remove": […], "increment": {…}})` cambia rutas de campo como `address.city`;
- `deleteDocument("orders/o1")` borra un documento.

Los valores son JSON simple, con `{"$timestamp": "…"}` para una marca de tiempo. El **perfil de escritura** de la conexión lee el documento. Es un perfil GCP con `roles/datastore.user`, o "el emulador" en una conexión al emulador. KUA muestra el documento antes y tal como lo escribirá, con los campos sensibles enmascarados, y el costo estimado. Una persona lo aprueba en la app de escritorio. Firestore solo escribe si el documento conserva la hora de actualización mostrada, así que un documento escrito entremedio aborta el cambio.

Cada cambio aplicado se puede deshacer, con la misma comprobación sobre lo que dejó el cambio. Google cobra un cambio como una lectura al proponerlo, y una lectura más una escritura o un borrado al aplicarlo: unos $0,0000015.

**Tablas DynamoDB en niveles 1 a 3.** (El editor PartiQL de la persona agrega `dynamodb:PartiQLSelect` a la política; los agentes nunca envían PartiQL.) Una conexión DynamoDB (motor `dynamodb`) muestra las tablas de un perfil de AWS que KUA ya tiene, guardado en Perfiles o `local:<nombre>` de `~/.aws`, en una región (la del perfil si queda vacía). No pide credenciales nuevas ni usa túnel. Solo se acepta un endpoint para DynamoDB Local en este equipo (`http://localhost:8000`) o un endpoint `https://…amazonaws.com`, así las credenciales del perfil no van a ningún otro lugar. En nivel 1 KUA hace solo llamadas que DynamoDB no cobra: `ListTables`, `DescribeTable`, `DescribeContinuousBackups`, `DescribeTimeToLive` y `DescribeLimits`, que también es la política de IAM que necesita. En nivel 1 nunca ejecuta `Query`, `Scan` ni `GetItem` y nunca lee un ítem. En nivel 2 (Pro o Team), `read_dynamodb_items` lee ítems de una tabla: `get` un ítem por su clave, `query` una partición (opcionalmente sobre un índice) o `scan`. KUA arma la petición a partir de unos pocos campos revisados, lee como mucho 100 ítems y una página (1 MB), con consistencia eventual salvo que el agente pida otra cosa, y enmascara los atributos cuyo nombre parece sensible, también los anidados. **AWS cobra estas lecturas:** bajo demanda, $0,125 por millón de unidades de lectura en us-east-1 (una lectura eventual de 8 KB es una unidad, así que una página completa de 1 MB cuesta unos $0,000016); una tabla aprovisionada las toma de su capacidad de lectura, que también usa la aplicación. Cada respuesta, y el registro de auditoría, llevan las unidades que informó DynamoDB y su costo; DynamoDB Local no cuesta nada. El nivel 2 también necesita `dynamodb:GetItem`, `dynamodb:Query` y `dynamodb:Scan` en la política de IAM del perfil. En nivel 1 los agentes ven:

- **Estructura** (`describe_database`): sin `schema`, las tablas con sus claves de partición y orden, el modo de capacidad, el conteo de ítems y el tamaño como los informa DynamoDB (los actualiza cada unas seis horas), los índices globales y locales con su proyección, la recuperación a un punto en el tiempo, el TTL, la protección contra borrado, los streams y las réplicas; con `schema` igual al nombre de una tabla, esa tabla con sus definiciones de atributos.
- **Salud:** los límites de capacidad de lectura y escritura de la cuenta en la región.
- **Advisor:** tablas sin recuperación a un punto en el tiempo (alta en producción), tablas de producción sin protección contra borrado, tablas o índices que no están `ACTIVE`, capacidad aprovisionada al 80 % o más del límite de la cuenta e índices globales con proyección `ALL` en tablas de 1 GiB o más. La capacidad consumida y los índices sin uso necesitan métricas de CloudWatch, que se cobran: el advisor dice que no las leyó.

**Nivel 3 (Pro o Team): cambios de ítems aprobados.** `preview_database_change` acepta un `putItem("table", {item})`, que agrega un ítem nuevo y nunca sobrescribe uno existente, un `updateItem("table", {key}, {"set": {…}, "remove": […], "add": {…}})` sobre atributos de primer nivel que no sean la clave, o un `deleteItem("table", {key})`. Los valores van en JSON simple. La conexión necesita un **perfil de escritura**: un perfil de AWS elegido en su pestaña de agentes de IA, que solo lee y escribe ítems para cambios aprobados. Dale `dynamodb:DescribeTable`, `GetItem`, `PutItem`, `UpdateItem` y `DeleteItem` sobre las tablas que los agentes pueden cambiar. DynamoDB no tiene rollback, así que KUA no ensaya el cambio. El perfil de escritura lee el ítem (lectura fuertemente consistente), y la solicitud lo muestra antes y después, con los atributos sensibles enmascarados, junto con el costo estimado. Cuando la persona lo aprueba en la app de escritorio, KUA vuelve a leer el ítem y escribe con la condición de que cada atributo siga teniendo el valor mostrado; si el ítem se escribió entretanto, el cambio se cancela. Cada cambio aplicado se puede deshacer con la misma comprobación. **AWS cobra los cambios:** una lectura fuertemente consistente al pedir el cambio, otra al aplicarlo, y una unidad de escritura por KB del mayor de los dos tamaños del ítem, antes y después. Bajo demanda en us-east-1 son $0,125 por millón de unidades de lectura y $0,625 por millón de unidades de escritura: unos $0,00000088 por cambiar un ítem de 1 KB. DynamoDB Local no cuesta nada.

- `describe_database` sin `schema` entrega el servidor, la memoria, los clientes y el keyspace. Con `schema` `db0`, `db1`… entrega una primera página de nombres de claves, agrupados por prefijo.
- `database_health` entrega el slow log por nombre de comando y duración, nunca sus argumentos, más un resumen de los clientes (nunca sus direcciones) y los eventos de latencia.
- `list_redis_keys` recorre el keyspace con `SCAN` y se detiene en su cantidad, y su cursor sigue desde ahí. Nunca se usa `KEYS`.
- `database_advisor` revisa la memoria contra `maxmemory`, las evicciones, la fragmentación, las claves grandes y las claves sin TTL de una muestra, los comandos lentos y bloqueantes, las conexiones, la persistencia y la tasa de aciertos.
- `read_redis_value` (nivel 2, Pro o Team) lee una clave. Un string llega hasta 4 KiB; una lista, set, sorted set, hash o stream entrega sus primeros 100 elementos, cada uno de hasta 512 bytes, con el tamaño total. Los datos binarios llegan en base64. Una clave cuyo nombre parece sensible (password, token, session, email…), y los campos de hash o stream con esos nombres, llegan como `[masked]`, igual que los nombres que agregues en las columnas enmascaradas de la conexión. Los tipos de módulo (JSON, series de tiempo) no se leen.

- En nivel 3, `preview_database_change` acepta un comando: `SET "clave" "valor" [EX segundos]`, `DEL "clave"` o `EXPIRE "clave" segundos`. Las claves y valores son palabras sueltas o strings JSON.
  - `SET` escribe un string y nunca reemplaza una clave de otro tipo. Sin `EX` quita el TTL de la clave, y la solicitud lo dice.
  - `DEL` borra una clave, una colección de a lo más 10.000 elementos.
  - El usuario de escritura lee la clave cuando se pide el cambio, y la solicitud la muestra ahora y después. No hay ensayo: Redis no tiene rollback. En cambio, cuando lo apruebas en Bases de datos → Solicitudes, KUA vigila la clave, comprueba que sigue como estaba y corre el comando en un solo `MULTI`/`EXEC`. Si la clave se escribe entremedio, el cambio se aborta.
  - KUA guarda la clave como estaba (su `DUMP`, cifrado, 30 días, hasta 10 MiB). Deshacer propone un `RESTORE` (o un `DEL` para una clave que el cambio creó), aprobado como cualquier otro; se aborta si la clave se escribió otra vez desde entonces.

En la app de escritorio, un clic en una clave en Bases de datos → Claves te muestra su valor, en páginas más grandes que continúan y sin enmascarar. Lee con el usuario de escritura de la conexión cuando lo hay. Como el visor de tablas, solo funciona en la app de escritorio.

En Redis, KUA solo corre comandos de lectura: `FLUSHALL`, `FLUSHDB`, `CONFIG SET`, `DEBUG`, `KEYS` y los scripts se rechazan antes de llegar al servidor. Los valores solo se leen en nivel 2, y solo con comandos acotados (`GETRANGE`, `LRANGE`, `HSCAN`, `SSCAN`, `ZRANGE`, `XRANGE` con un límite), nunca `GET` ni `HGETALL`. Dale a KUA un usuario ACL que solo pueda leer métricas y metadatos de claves:

```
ACL SETUSER kua_ro on >password ~* resetchannels -@all +info +ping +select +scan +type +pttl +ttl +memory|usage +memory|stats +slowlog|get +slowlog|len +client|list +latency|latest +config|get +acl|whoami +dbsize
```

Para el nivel 2, agrega las lecturas de valores acotadas: `+strlen +getrange +llen +lrange +hlen +hscan +scard +sscan +zcard +zrange +xlen +xrange`.

El editor de comandos del espacio de trabajo (tuyo, no de los agentes) lee con el mismo usuario de lectura. Necesita las lecturas del nivel 2 más `+exists +hget +hmget +hstrlen +hexists +sismember +zscore +zrank +zscan +xrevrange`.

Para el nivel 3, dale a la conexión un usuario de escritura aparte, limitado a las claves que los agentes pueden cambiar (`~prefijo:*`). Necesita las lecturas del nivel 2 más `+set +del +expire +dump +restore +watch +unwatch +multi +exec +discard`.

`explain_query` es nivel 2 y no 1 porque un plan puede revelar valores: una condición sobre una fila puede volverse "Impossible WHERE", un bit a la vez. El nivel se comprueba en cada llamada a `/api/cloud/mysql/query` y `/explain`, también sin la cabecera del servidor MCP.

Enmascarar por nombre no es perfecto: una expresión o un alias pueden llevar un valor con otro nombre. Lo que lee un agente se envía a su proveedor de modelo. Cada lectura y rechazo de un agente queda en el audit log (categoría MySQL, actor MCP) con su sentencia, el número de filas y las columnas enmascaradas, nunca los valores.

### Proponer cambios en MySQL

En el nivel 3, un agente puede proponer un cambio con `preview_database_change`. Solo tú lo aplicas, en la app de escritorio de KUA. Ninguna herramienta ni ruta HTTP aplica un cambio, así que un `confirm: true` de un agente no hace nada, y un agente tampoco puede rechazarlo. El agente lee el resultado con `get_database_change`.

La conexión necesita un segundo usuario de MySQL para escribir (**Cambios aprobados en KUA** en el formulario de conexión). KUA lo usa para ensayar un cambio y aplicar los que apruebes. Dale solo los permisos que necesiten tus cambios, por ejemplo `GRANT SELECT, INSERT, UPDATE, DELETE, TRIGGER ON shop.* TO 'kua_rw'@'%';`. Necesita `SELECT` para bloquear y comparar las filas que toca un cambio. MySQL muestra los triggers de una tabla solo a un usuario con `TRIGGER` sobre ella: concédelo para que KUA los vea. KUA nunca crea un trigger.

1. **La sentencia.** Un `INSERT`, `UPDATE`, `DELETE` o `REPLACE` sobre una tabla escrita con su esquema, o `CREATE TABLE`, `CREATE INDEX`, `ALTER TABLE`, `DROP INDEX`, `ANALYZE TABLE`, `OPTIMIZE TABLE` o `SET PERSIST` de [algunos ajustes del servidor](advisor.md#advisor-mysql), de como máximo 4.000 caracteres, para que puedas leerla entera. `DROP TABLE`, `TRUNCATE`, `GRANT`, `RENAME`, particiones, `CREATE TABLE … SELECT`, motores distintos de InnoDB, procedimientos, varias tablas o varias sentencias quedan para que los ejecute una persona. `UPDATE` y `DELETE` solo funcionan en tablas InnoDB y tocan como máximo 10.000 filas. `LIMIT` necesita `ORDER BY`.
2. **El mismo resultado cuando lo apruebas.** Un cambio no puede depender de cuándo o cómo se ejecuta. Se rechazan las funciones de tiempo y azar (`NOW()`, `RAND()`, `UUID()`), las variables (`@x`, `@@x`), las funciones de sesión (`USER()`, `CONNECTION_ID()`), las secuencias y las funciones almacenadas: el agente escribe el valor. También se rechazan los caracteres invisibles o que cambian la dirección del texto.
3. **Lo que lee.** Antes de ejecutar nada, KUA lee con el usuario de lectura lo que lee el cambio: su `WHERE`, los valores que escribe y cualquier subconsulta. Un cambio no puede leer una tabla, ni mostrar un valor, que el usuario de lectura no podría leer en el nivel 2.
4. **El ensayo.** KUA cuenta las filas y muestra hasta 5 antes y después, enmascaradas como en las lecturas, y el plan. Ejecuta el cambio en una transacción que deshace, y guarda una huella de las filas que toca, antes y después. El DDL no se ensaya, porque MySQL lo confirma de inmediato. Una tabla con triggers tampoco se ensaya, porque un trigger puede escribir donde un rollback no llega. Las claves foráneas en cascada se listan, y se rechazan si llegan a un esquema que los agentes no pueden usar. Una conexión de producción rechaza el DDL salvo que **DDL en producción** sea Sí.
5. **El riesgo.** Producción, DDL, sin `WHERE`, más de 1.000 filas, triggers, cascadas, una copia de la tabla o sin ensayo hacen que un cambio sea de riesgo alto o medio.
   Para el DDL, KUA estima cómo lo ejecuta MySQL en línea, según la versión del servidor y las columnas de la tabla: **INSTANT** (solo metadatos), **INPLACE** (sin copiar la tabla, quizá reconstruyéndola) o **COPY** (copia la tabla y las escrituras esperan), y el bloqueo: ninguno, compartido (las escrituras esperan) o exclusivo. MySQL no tiene un ensayo para `ALTER TABLE`, así que es una estimación. Para asegurarte, escribe `ALGORITHM=INSTANT` o `ALGORITHM=INPLACE, LOCK=NONE` en la sentencia: MySQL la rechaza en vez de ejecutarla más lenta o con más bloqueo.
6. **Tu aprobación.** La solicitud aparece en **Databases → Solicitudes**, con un contador en la barra lateral y una notificación del sistema. **Aprobar y aplicar…** abre una confirmación de la app de escritorio con la sentencia completa, el entorno, las filas, las cascadas y los triggers. El motivo del agente va al final, marcado como no revisado. El navegador puede leer y rechazar solicitudes, pero no aprobarlas. Cuando hay varias solicitudes esperando en la conexión, **Aprobar todas (N)…** las muestra en una sola confirmación, hasta 20 (el máximo que una conexión deja pendientes). Cada sentencia se ve completa, numerada en el orden en que KUA las aplica, de la más antigua a la más nueva, con su entorno, riesgo, filas y avisos. KUA las aplica una por una, cada una revisada como se explica abajo. Se detiene en la primera que no se aplica: las siguientes quedan pendientes, porque pueden depender de ella. Las de deshacer se aprueban desde su propia tarjeta, y las sentencias demasiado largas para mostrarlas juntas se aprueban una por una.
7. **La aplicación.** KUA vuelve a comprobar el nivel, la sentencia y los esquemas, y aplica solo el SQL que mostró el diálogo. Bloquea las filas en una transacción con un límite de 2 minutos. Si cambiaron desde el ensayo, si cambiaría más filas o si daría otros valores, KUA lo deshace y lo marca como abortado. Si no, lo confirma y guarda la posición del binary log cuando el servidor la entrega.

**Deshacer un cambio.** Cuando KUA aplica un `UPDATE` o `DELETE` de hasta 1.000 filas, lee esas filas completas dentro de la misma transacción y guarda la sentencia que las restaura: un `INSERT` de las filas borradas, o un `UPDATE` que devuelve las columnas que cambiaron, por clave primaria. La guarda cifrada como tus otros secretos (AES-256-GCM, clave en el llavero del sistema), aparte de la solicitud, durante 30 días. **Deshacer** en **Databases → Solicitudes** propone esa sentencia como una solicitud nueva, ensayada y aprobada como cualquier otra; el nivel de agentes y los esquemas no la limitan, porque la pides tú. Los agentes no ven estas solicitudes, y la versión de navegador ve que existe pero no sus valores. No hay deshacer para DDL, `INSERT`, tablas sin clave primaria, un cambio de la clave primaria, cambios que pasan en cascada por claves foráneas, o valores que KUA no puede volver a escribir tal cual (geometrías, vectores). Deshacer restaura las filas como estaban entonces y sobrescribe lo que se haya escrito en ellas después: si las filas cambiaron después del cambio, la solicitud es de riesgo alto y lo dice.

Lo que KUA no revisa: las filas que cambian por cascadas (se listan, no se cuentan), qué filas agrega un `INSERT` o `REPLACE` (solo cuántas), los triggers y cascadas que los usuarios no ven, y una columna cuyo nombre oculta un valor sensible. Estas protecciones valen frente a un agente que usa KUA por MCP. Un programa que corre como tú en este computador no puede ampliar la configuración de la conexión ni aprobar un cambio sin la app de escritorio (ver [Lo que solo hace la app de escritorio](#lo-que-solo-hace-la-app-de-escritorio)), pero puede leer tus archivos igual que tú.

Una solicitud espera 24 horas y luego vence; como máximo esperan 20 por conexión. Eliminar una conexión cancela sus solicitudes en espera (la confirmación dice cuántas) y olvida su historial de carga y el deshacer de sus cambios y de las ediciones del visor; nada puede aprobar una solicitud cuya conexión ya no existe. Cada paso queda en el audit log (categoría MySQL): pedido, rechazado por KUA, aplicado, abortado, fallido, rechazado y cancelado, con quién pidió y quién aprobó, nunca los valores.

### Cambiar KUApps desde un agente

Un agente puede cambiar una KUA Application en dos pasos, y solo mientras lo permitas: **Conectar un agente IA → Permitir que agentes cambien KUApps** (apagado por defecto, guardado en este computador). Apagado, los agentes igual pueden leer y previsualizar.

1. `preview_application_change` dice qué cambiaría y devuelve un `planId` válido por 15 minutos. No cambia nada.
2. Apruebas la vista previa en el agente. Después `apply_application_change` ejecuta ese plan con `confirm: true`.

| Operación | Datos | Lo que nunca hace |
| --- | --- | --- |
| `application.create` | `name`, `environment`, `team`, `scopes` | crear recursos en la nube |
| `application.update` | `name`, `environment`, `team` | |
| `resources.attach` | `resources[]` con `provider`, `type`, `key`, `name` y su scope: un ARN, o `scopeId` y `location`; `kubeContext` en Kubernetes. Solo un nombre se rechaza | activar la recolección |
| `resources.detach` | `resourceIds[]` (de `list_application_resources`) | borrar el recurso en la nube |
| `view.link` / `view.unlink` | `projectId` | borrar la vista |
| `scopes.add` / `scopes.remove` | `provider`, `scopeId`, `location` (o `scopeKey` para quitar); quitar avisa cuántos recursos dejan de recolectarse | |
| `resource.update` | `resourceId`, `enabled`, `name`, `service`, `logGroup`; activar muestra su costo de recolección | |
| `thresholds.update` | `thresholds` (tasa de error, duración, 5xx y latencia de load balancer y de Cloud Run, pods listos, reinicios, firmas recurrentes) | |
| `collection.update` | `pollingEnabled`: encendido programa la recolección cada 30 minutos; la vista previa muestra las llamadas y los USD estimados por ejecución y por mes | recolectar antes de que apruebes |
| `collection.run` | nada: recolecta una vez ahora; la vista previa muestra el costo de una ejecución | |
| `recommendations.dismiss` | `identityKeys[]` de `recommend_application_resources` | |

Los costos de recolección se estiman a precio de lista: CloudWatch `GetMetricData` USD 0,01 por cada 1.000 métricas y, para logs de Lambda, `FilterLogEvents` (sin cargo por petición; transferencia de datos USD 0,09 por GB después de 100 GB gratis al mes). Las señales de GCP usan la API de lectura de Cloud Monitoring: USD 0,50 por millón de series temporales devueltas después del primer millón gratis por cuenta de facturación al mes (una serie por métrica y ejecución). Las ejecuciones de Glue y la recolección de Kubernetes no tienen costo cloud.

- **Las vistas previas desactualizadas se rechazan.** Si la aplicación cambió después de la vista previa, aplicar responde `409 REVISION_CONFLICT` con la revisión actual y no escribe nada: vuelve a previsualizar.
- **Un plan, una escritura.** Se aplica el plan tal cual; el agente no puede cambiarlo entre medio. Aplicar el mismo `planId` otra vez devuelve el resultado registrado. Si se pierde una respuesta, `get_application_change` dice si se aplicó.
- **Los resultados parciales son explícitos.** Cada recurso asociado o desvinculado tiene su propio resultado; un plan donde algunos fallaron queda `partial`.
- **Auditado.** Cada aplicación de un plan queda en el registro de auditoría con el cliente (`mcp`), la aplicación, la operación, el plan y las revisiones antes y después, sin datos de los recursos ni perfiles.
- No hay herramientas para borrar aplicaciones ni infraestructura.

::: info Próxima versión
En KUA 2.0.0, **Conectar un agente de IA** instala el servidor MCP en Claude Code (`claude mcp add`) y Codex CLI, y muestra el JSON y el TOML para otros clientes. El plugin de Claude Code, la extensión de Claude Desktop (`kua.mcpb`) y las pestañas de Cursor, Windsurf, Gemini CLI y Kiro descritas abajo llegan con la próxima versión.
:::

### Configuración desde la app

Haz clic en el ícono de **enchufe** junto a "Copiar para agente IA" (en cualquier Advisor o en las recomendaciones de logs) para abrir **Conectar agentes IA**:

- **Instalar en Claude Code / Instalar en Codex** agrega el servidor al agente por ti (alcance de usuario, reemplazando una entrada `kua` anterior). Necesita el comando `claude` o `codex` en el PATH de este equipo; si no está, ejecuta el comando que se muestra en la terminal donde usas el agente.
- **Verificar conexión** arranca el servidor tal como lo hará el agente y comprueba que llega a este KUA: muestra cuántas herramientas y perfiles ve, o qué falla (KUA cerrado, otro KUA abierto, el servidor no arranca).
- La configuración para Claude Code, Codex CLI, clientes JSON (`.mcp.json`, Cursor, VS Code) y el `config.toml` de Codex queda lista para copiar, con las rutas de tu instalación. Las rutas de Windows usan barras normales, así sobreviven al pegarlas en bash, PowerShell o cmd.

Con la app instalada, el servidor corre con el ejecutable de KuaDashboard en modo Node (`ELECTRON_RUN_AS_NODE=1`), así que no necesitas Node.js. Si mueves o reinstalas KUA, vuelve a instalar o copiar la configuración. Las secciones siguientes muestran la configuración desde una copia del repositorio.

### Cómo encuentra a KUA

El servidor encuentra solo el KUA que está corriendo, en cualquier puerto: la app instalada (`7190`), desarrollo (`7192`) u otro. Cada KUA anota dónde escucha en `~/.kuadashboard/run/` mientras corre, y el servidor toma el más reciente que responde. Si KUA está cerrado, se le avisa al agente al conectarse, y el servidor vuelve a buscar en la siguiente llamada: basta con abrir KUA después.

Define `KUA_URL` solo para apuntar el servidor a un KUA concreto (por ejemplo, cuando hay dos abiertos).

### Requisitos (desde el repositorio)

- Node.js 18 o superior.
- Una copia del repositorio de KUA (el servidor es `mcp/server.mjs`; no tiene dependencias que instalar).
- KuaDashboard abierto.

### Claude Code

La forma más simple es el plugin de KUA: **Instalar en Claude Code** en **Conectar un agente de IA** lo instala desde este computador, sin descargar nada (KUA mantiene un marketplace local con el plugin de su propia versión en `~/.kuadashboard/claude-plugin`; un Claude Code sin plugins recibe solo el servidor MCP). El plugin agrega el servidor MCP de KUA y una skill `kua` que le dice a Claude cómo trabajar con KUA: empezar por el Advisor y la inteligencia de logs, verificar el estado actual antes de cambiar nada, mostrar el costo y preguntar antes de operaciones con cargo o destructivas, y nunca copiar secretos ni logs crudos al repositorio.

Desde el propio Claude Code, el mismo plugin se instala desde GitHub:

```text
/plugin install kua --marketplace lnavarrocarter/kuadashboard
```

En Claude Code anterior a 2.1.275, agrega primero el marketplace con `/plugin marketplace add lnavarrocarter/kuadashboard` y luego `/plugin install kua@kuadashboard`. El plugin necesita Node.js en el PATH. Inicia el servidor MCP del KUA instalado en este computador: cada KUA registra cómo iniciarlo en `~/.kuadashboard/run/mcp-launch.json` (la app instalada gana sobre un KUA ejecutado desde el repositorio), así el servidor siempre coincide con tu versión de KUA. Si KUA nunca se ejecutó aquí, el servidor responde sin herramientas y le dice a Claude que instale y abra KUA. Verifícalo con `/mcp`: el servidor es `plugin:kua:kua`.

Sin el plugin, agrega el servidor a mano:

```bash
claude mcp add kua --scope user -- node /ruta/a/kuadashboard/mcp/server.mjs
```

O, para compartirlo con un proyecto, agrégalo a `.mcp.json` en la raíz del proyecto:

```json
{
  "mcpServers": {
    "kua": {
      "command": "node",
      "args": ["/ruta/a/kuadashboard/mcp/server.mjs"]
    }
  }
}
```

Compruébalo con `/mcp` dentro de Claude Code.

### Claude Desktop

**Instalar en Claude Desktop** en **Conectar un agente de IA** abre `kua.mcpb`, la extensión de Claude Desktop que viene con KUA, y Claude Desktop muestra su diálogo de instalación (luego aparece en **Configuración → Extensiones**). **Descargar kua.mcpb** guarda el mismo archivo para instalarlo a mano, por ejemplo desde KUA en un navegador. La extensión inicia el servidor MCP del KUA instalado en este computador, como el plugin de Claude Code, así que siempre coincide con tu versión de KUA; su ajuste opcional **Dirección de KUA** fuerza un KUA (déjalo vacío para encontrar el que está en ejecución). Sin la extensión, agrega el JSON que muestra esa pestaña a `claude_desktop_config.json` (**Configuración → Desarrollador → Editar configuración**).

### Codex CLI

```bash
codex mcp add kua -- node /ruta/a/kuadashboard/mcp/server.mjs
```

O agrégalo a `~/.codex/config.toml`:

```toml
[mcp_servers.kua]
command = "node"
args = ["/ruta/a/kuadashboard/mcp/server.mjs"]
```

### VS Code

La [extensión de KUA para VS Code](./vscode) registra el servidor MCP de KUA para el chat del editor, sin configurar nada. Sin la extensión, agrega la entrada `kua` a `.vscode/mcp.json` con el comando de abajo.

### Cursor, Windsurf, Gemini CLI y Kiro

**Conectar un agente de IA** tiene una pestaña para cada uno. **Instalar** agrega una entrada `kua` al archivo MCP del agente y conserva todo lo demás: otros servidores y, en Gemini CLI, el resto de su configuración.

| Agente | Archivo |
|---|---|
| Cursor | `~/.cursor/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| Gemini CLI | `~/.gemini/settings.json` |
| Kiro (IDE y `kiro-cli`) | `~/.kiro/settings/mcp.json` (`$KIRO_HOME/settings/mcp.json` si `KIRO_HOME` está definido) |

La pestaña dice si KUA ya está en el archivo, y **Quitar** saca solo la entrada de KUA. Un archivo que no es JSON válido (por ejemplo, con comentarios) nunca se reescribe: KUA lo avisa y tú lo corriges primero. Reinicia el agente después de instalar.

El IDE de Kiro y `kiro-cli` leen el mismo archivo de usuario, así que una instalación sirve para ambos; en `kiro-cli`, `/mcp` muestra el servidor. Un `.kiro/settings/mcp.json` en un workspace se suma a él (y gana para un servidor con el mismo nombre), así que no pongas `kua` ahí.

### Otros clientes

Cualquier cliente que ejecute servidores MCP locales por stdio usa el mismo comando: `node /ruta/a/kuadashboard/mcp/server.mjs`.

ChatGPT (web y escritorio) solo se conecta a servidores MCP remotos por HTTPS, lo que implicaría exponer KUA a internet. Ahí usa el brief copiado.

### Problemas comunes

Empieza por **Verificar conexión** en Conectar agentes IA: nombra el problema. Dentro del agente, `/mcp` muestra el servidor y su estado.

| Lo que ves | Qué hacer |
| --- | --- |
| `Connection closed` al iniciar el agente | El comando no arrancó. En Windows solía ser una ruta pegada que perdió sus barras invertidas (`C:Users…`): vuelve a instalar con el botón o vuelve a copiar la configuración (ahora las rutas usan barras normales). |
| "KUA is not running at …" | Abre KuaDashboard. El servidor vuelve a buscar en la siguiente llamada; no hace falta reiniciar. |
| "Hay otro KUA abierto en …" (al verificar) | Hay dos KUA abiertos (por ejemplo, la app instalada y desarrollo) y el servidor lee el más reciente. Cierra uno, o define `KUA_URL` con el que quieres. |
| "KUA has no AWS/GCP profile" | Pasa `profile` con el nombre de un perfil de la CLI de AWS o de una configuración de gcloud de este equipo (el error los lista), o agrega el perfil en KUA con el ícono de llave de la barra superior (Env Manager). |
| "This MCP server is X" después de actualizar KUA | El agente sigue usando el servidor de la versión anterior: abre una nueva sesión del agente. |

### Ejemplos de prompts

- "Usa KUA para leer el Advisor de AWS del perfil prod y corrige los hallazgos altos en nuestro Terraform."
- "Lee la inteligencia de logs de /aws/lambda/orders en KUA, encuentra el código que lanza esos errores y propón una corrección."
- "Revisa el Advisor de Kubernetes del namespace shop y actualiza el chart de Helm para agregar requests, limits y probes."
- "Lee la aplicación Checkout en KUA y dime qué recursos tienen señales desactualizadas o sin datos."

## Privacidad

- Los briefs y las respuestas del MCP solo contienen lo que KUA ya muestra en pantalla.
- KUA sanitiza las muestras de logs antes de guardarlas; los valores sensibles se cuentan por tipo, nunca se copian.
- Las credenciales de los perfiles nunca salen de KUA: `list_profiles` devuelve solo id, nombre y proveedor.
- Las herramientas de KUA Application leen la aplicación con el mismo servicio de KUApps que la UI. Un nombre compartido por varias aplicaciones necesita el id, y una vista solo se entrega a través de la aplicación a la que pertenece. Indican qué scopes puede leer este computador, no qué perfil llega a ellos.
- Una vez que el brief llega a un agente, lo procesa el proveedor de ese agente según sus propios términos.
