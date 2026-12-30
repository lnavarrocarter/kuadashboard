---
title: "Observabilidad local de aplicaciones (APM) para Lambda y Kubernetes"
description: "APM local en KUA: pertenencia confirmada de Lambda y Kubernetes, agregados de 30 minutos, umbrales, dependencias y controles de costo, sin provisionar nada en la nube."
---

# Observabilidad Local de Aplicaciones

::: tip Tus propias máquinas y aplicaciones
Para hosts, bases de datos y trazas de aplicaciones, ver [Agente de host, trazas y dependencias](/es/features/host-agent).
:::

KuaDashboard incluye una vista APM local por proveedor en **Observabilidad > AWS/GCP/Vercel > Aplicaciones**. Agrupa recursos cloud y workloads de Kubernetes confirmados explícitamente en aplicaciones, sin instalar agentes ni crear recursos cloud.

**Observabilidad > General > Aplicaciones** no requiere proveedor cloud ni perfil de credenciales. Se usa para aplicaciones sólo Kubernetes que pueden abarcar cualquier contexto kubeconfig. Elegir AWS, GCP o Vercel sigue siendo opcional y habilita el inventario de ese proveedor durante la configuración.

La pestaña **Topología** evalúa cada aplicación localmente. Informa puntuación estructural, cobertura conectada, recursos aislados, relaciones genéricas y sugerencias de dependencia explicables. Las sugerencias usan nombres, tipos compatibles y ámbito Kubernetes como evidencia; nunca se guardan como dependencias causales hasta que las confirmes. Para Step Functions y Lambda, revisa definiciones ASL, trazas o logs correlacionados antes de confirmar enlaces de ejecución.

En aplicaciones AWS, **Analizar definiciones AWS** lee bajo demanda la definición ASL de las Step Functions asociadas. Las invocaciones Lambda directas, subflujos, envíos SQS y tareas ECS se convierten en sugerencias con 100% de confianza cuando el recurso referenciado ya pertenece a la aplicación. Las referencias fuera del APM se agrupan para que puedas agregar explícitamente el recurso, ejecutar nuevamente el análisis y confirmar la dependencia resultante. Las definiciones y parámetros de ejecución nunca se guardan.

La pestaña **Trazas** realiza una búsqueda explícita y de solo lectura. Ingresa un request/correlation ID para inspeccionar hasta 10 ejecuciones recientes por cada Step Function asociada, un ARN de ejecución conocido o el ARN de una Step Function asociada para trazar su ejecución más reciente. El historial de Step Functions forma la secuencia ordenada y destaca eventos Lambda, ECS, S3 y subflujos. Por defecto, KUA devuelve las rutas JSON coincidentes y la estructura de la entrada, oculta sus valores y solicita el historial sin payloads de eventos. La traza no se persiste. Cada llamada a Step Functions consume el presupuesto AWS local.

Activa **Mostrar request/response sanitizados** para inspeccionar entradas, parámetros, salidas, errores y causas de la ejecución y de cada paso. Esta opción solicita datos de ejecución a AWS únicamente para la traza explícita actual. KUA oculta campos habituales de credenciales y datos personales, trunca estructuras grandes y no persiste los valores devueltos. Al pegar el ARN de una Step Function también muestra hasta 10 ejecuciones recientes para seleccionar una ejecución específica.

## Fuentes de Datos

- **Lambda**: KUA lee CloudWatch Logs con `FilterLogEvents` y extrae agregados de las líneas `REPORT` de Lambda. Un ciclo de recolección lee como máximo dos páginas de 500 eventos por función habilitada.
- **Kubernetes**: KUA lee CPU y memoria desde `metrics.k8s.io` con un contexto kubeconfig aislado. Las métricas ya cargadas por otra vista de KUA pueden capturarse de forma oportunista sin otra solicitud.
- **Topología GCP**: los servicios Cloud Run y Cloud Functions pueden asociarse con aplicaciones GCP. De Cloud Run, KUA también recolecta solicitudes, errores 5xx y latencia p95 desde Cloud Monitoring. Los contextos GKE se detectan desde kubeconfig y sus workloads usan el colector Kubernetes.
- **Topología Vercel**: los proyectos Vercel pueden asociarse con aplicaciones Vercel. Como Vercel no ofrece un Kubernetes administrado, enlazar un contexto Kubernetes siempre es explícito.
- **Métricas de plataforma**: los recursos de plataforma GCP y Vercel permanecen sólo como topología hasta habilitar un colector específico. KUA no presenta el estado del inventario como métrica APM.
- **Endpoints de SageMaker AI**: por cada variante de producción, KUA lee de [CloudWatch](https://docs.aws.amazon.com/sagemaker/latest/dg/monitoring-cloudwatch.html) las invocaciones, los errores 4xx y 5xx, la latencia del modelo y la que agrega SageMaker, y el uso de CPU, memoria y GPU. Consulta [Endpoints de SageMaker](#endpoints-de-sagemaker).
- **Buckets**: las mediciones se reducen a buckets UTC de 30 minutos que contienen sólo valores `count`, `sum`, `min`, `max` y `last`.
- **Tasas históricas de logs**: los grupos de logs cacheados explícitamente que se asocian con recursos de una aplicación aportan tasas de errores y warnings en buckets de 30 minutos, desde agregados locales sanitizados que se conservan hasta 30 días. Los gráficos muestran la última sincronización e identifican scopes sin caché o no disponibles; nunca incluyen líneas de log crudas.

KUA no persiste líneas de log raw, payloads de solicitud o respuesta, credenciales, secretos, variables de entorno ni tags arbitrarios de recursos en la base APM.

## Aplicaciones y Correlación

Las aplicaciones, la pertenencia de recursos y las dependencias son registros locales. Pertenencia y dependencia tienen significados distintos:

- Un tag o label puede identificar pertenencia a una aplicación.
- La similitud de nombre es sólo una sugerencia.
- El análisis de candidatos recibe el inventario ya cargado en la UI y realiza cero lecturas AWS o Kubernetes.
- Un recurso se asocia sólo después de confirmar su checkbox.
- Una dependencia se guarda sólo tras confirmación manual explícita. La pertenencia nunca crea una dependencia.

El análisis de candidatos es manual y nunca lo ejecuta el scheduler de 30 minutos.

## Recolección y Control de Coste

El polling está deshabilitado por defecto. Cuando se habilita, se ejecuta cada 30 minutos, sin ejecuciones solapadas ni solicitudes de recuperación. La recolección manual muestra una confirmación antes de leer datos cloud.

KUA reserva las solicitudes AWS iniciadas por APM contra un límite local de **100.000 solicitudes por perfil y mes UTC** antes de realizarlas. El límite es una protección, no una garantía de facturación: las lecturas de CloudWatch Logs pueden tener coste según los precios y el free tier de la cuenta AWS. Las lecturas de topología GCP/Vercel, las lecturas Kubernetes y la captura oportunista no consumen el ledger AWS.

### Endpoints de SageMaker

Abre AWS desde una aplicación, ve a **SageMaker AI**, abre **Detalles** en un endpoint, acepta el costo y pulsa **Agregar a la aplicación**. Agregarlo no lee CloudWatch: las métricas se leen con **Recolectar ahora** o con la recolección programada, si la activaste.

- **Costo**: cada recolección pide 11 métricas por variante en una sola llamada `GetMetricData`: 9 métricas, más el número de muestras de las dos latencias. A USD 0.01 por cada 1.000 métricas y una recolección cada 30 minutos, una variante cuesta unos USD 0.16 al mes. CloudWatch también cobra las métricas que vuelven sin datos. La llamada cuenta para el límite local de solicitudes y necesita el permiso `cloudwatch:GetMetricData`.
- **Variantes**: KUA admite hasta 10 variantes de producción por endpoint. Si no conoce las variantes, no pide métricas. Cuando cambien, agrega de nuevo el endpoint para actualizarlas. Las variantes sombra no se incluyen.
- **Salud**: cada variante se compara por separado con los umbrales de tasa de error (solo 5xx) y de duración promedio (latencia del modelo). KUA muestra la peor. Si una variante no tiene tráfico o le falta alguna de estas métricas, la salud del endpoint es desconocida, salvo que otra variante supere un umbral.
- **Región**: una aplicación con perfil propio solo lee su región. KUA no agrega las métricas de un endpoint de otra región.
- **Consentimiento**: el servidor de KUA también exige el costo aceptado, así que la API local no puede agregar métricas sin él. Una solicitud que agrega un endpoint con variantes necesita `collectionCostConsent` con `applicationId`, `arn`, `region`, `variants` y `metricsPerCollection`; si falta o no coincide, responde 400 con el código `COLLECTION_COST_CONSENT_REQUIRED`. Las variantes nuevas o cambiadas necesitan otro consentimiento; las mismas, no. Un endpoint agregado sin variantes, por ejemplo por un agente mediante MCP, entra a la aplicación sin métricas.
- **CPU y GPU**: AWS suma el uso de todos los núcleos o GPU, así que el valor puede pasar de 100%. KUA lo muestra tal como se publica.
- **Datos que faltan**: una métrica sin datos no aparece, y nunca se muestra como cero. Si CloudWatch responde de forma incompleta, KUA no guarda esa lectura y la repite en la siguiente recolección.
- **Logs**: los logs de los endpoints y de los trabajos de entrenamiento todavía no se leen desde la aplicación.

KUA nunca invoca una Lambda, modifica un workload, crea una métrica ni provisiona un recurso AWS durante la recolección APM.

## Umbrales

Cada aplicación tiene umbrales locales para tasa de error observada, duración Lambda promedio, porcentaje de pods listos, delta de reinicios, y tasa 5xx y latencia p95 de los balanceadores y los servicios Cloud Run (5 % y 1.000 ms por defecto). Las señales pueden deshabilitarse de forma independiente. La salud es `unknown` hasta que al menos un umbral habilitado tenga datos, `healthy` cuando todos los valores evaluados cumplen y `degraded` cuando algún valor vulnera su umbral. Un servicio Cloud Run sin solicitudes recientes queda en `unknown`: la falta de tráfico no demuestra que esté sano.

El motor compartido de umbrales también evalúa la tasa reciente de errores de logs cacheados y el crecimiento de firmas sanitizadas recurrentes frente a las 24 horas anteriores. Los incumplimientos de logs contribuyen a la salud de la aplicación y a los hallazgos SLO del Advisor de producto de KUApps. La evaluación usa sólo agregados guardados y no inicia solicitudes cloud.

## Retención y Almacenamiento Local

Los buckets de métricas, cursores y ejecuciones de recolección se conservan durante **90 días**. El ledger de solicitudes AWS se conserva 15 meses para mantener auditables los límites mensuales UTC. La limpieza se ejecuta localmente una vez al día.

El archivo SQLite se llama `apm-observability.sqlite3`:

- Electron lo guarda en el directorio de datos de usuario de KUA provisto por el sistema operativo.
- El modo web/servidor usa `~/.kuadashboard/` por defecto.
- `KUA_DATA_DIR` permite cambiar el directorio.

El directorio se crea con modo `0700` y la base con modo `0600` en sistemas con permisos POSIX. SQLite usa modo WAL.

## Backup y Borrado

Cierra KUA antes de copiar o restaurar `apm-observability.sqlite3`. Esto permite que SQLite cierre el WAL correctamente; copiar sólo el archivo principal mientras KUA está en ejecución puede producir un backup incompleto.

Eliminar una aplicación borra sus recursos locales, dependencias, métricas, cursores y ejecuciones mediante las reglas cascade de SQLite. Para borrar todo el historial APM, cierra KUA y elimina `apm-observability.sqlite3` junto con los archivos `-wal` y `-shm` correspondientes. KUA crea una base vacía al iniciar de nuevo. Esto no elimina recursos cloud ni perfiles de credenciales.
