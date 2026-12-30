---
title: Funcionalidades del Dashboard Kubernetes y Multi-Cloud
description: Conoce las funcionalidades de KUA para gestionar Kubernetes, AWS, GCP, Vercel, Proxmox VE, Docker, bases de datos, logs, Helm, port forwarding, el Advisor, KUA Applications, agentes de IA (MCP) y credenciales cifradas.
---

# Resumen de Funcionalidades

KuaDashboard proporciona una interfaz unificada para gestionar clústeres de Kubernetes y recursos cloud. ¿Buscas algo en particular? Mira KUA como [dashboard de Kubernetes](/es/kubernetes-dashboard), [dashboard multi-cloud](/es/multi-cloud-dashboard), [dashboard de AWS](/es/aws-dashboard), [alternativa a la consola de Google Cloud](/es/google-cloud-console-alternative), [dashboard de Vercel](/es/vercel-dashboard) o [alternativa a Lens](/es/lens-alternative).

![KuaDashboard — Vista de Nodes](/screenshots/dashboard-nodes.png)

## Kubernetes

| Funcionalidad | Recursos |
|---------------|----------|
| **Navegar, Filtrar & Seleccionar** | Pods, Deployments, StatefulSets, DaemonSets, ReplicaSets, Jobs, CronJobs, Services, Ingresses, Endpoints, EndpointSlices, ConfigMaps, Secrets, PVCs, PVs, StorageClasses, ResourceQuotas, LimitRanges, HPAs, PDBs, Leases, Nodes, Events y recursos de cluster |
| **Reiniciar** | Deployments, StatefulSets |
| **Escalar** | Deployments, StatefulSets |
| **Ver/Editar YAML + Aplicar** | Todos los recursos |
| **Buscar/Lint/Guardar YAML** | Búsqueda confirmada, validación, botón de guardado, ruta de sección y autocompletado |
| **Operaciones Masivas** | Seleccion multiple y eliminacion masiva para recursos soportados |
| **Panel de Detalle de Recursos** | Resumen por tipo, secciones data/env editables, arbol YAML estructurado, eventos, metricas y panel lateral ajustable |
| **Edicion de Config y Secrets** | Edicion clave/valor para ConfigMaps y Secrets, mas variables de entorno de workloads |
| **Metricas & Eventos** | CPU/memoria via metrics.k8s.io, fallback Prometheus, metricas de Nodes y notificaciones de eventos relacionados |
| **Flujo de Instalacion Helm** | Buscar charts, instalar/actualizar en el cluster activo, ver releases instalados y desinstalar releases |
| **Streaming de Logs en Vivo** | Pods, Deployments, StatefulSets, DaemonSets (WebSocket, multi-contenedor) |
| **Búsqueda/Descarga de Logs** | Búsqueda de texto, filtros por fecha serializada y exportación `.log` |
| **Shell Interactiva** | Pods (exec vía WebSocket) |
| **Eliminar** | Todos los recursos |
| **Cordon / Uncordon** | Nodes |
| **Drain** | Nodes (cordon + evict pods) |
| **Ordenamiento por Age** | Formato de antiguedad legible con ordenamiento numerico por duracion |
| **Multi-contexto** | Cambiar contextos desde el encabezado |
| **Multi-namespace** | Selector global de namespace (incluyendo "Todos los namespaces") |
| **Importar Kubeconfig** | Pegar YAML, elegir un archivo local en Electron o registrar una ruta kubeconfig existente |

## Proveedores Cloud

### AWS
- **Lambda** — Listar funciones, ver configuraciones, invocar
- **ECS** — Navegar clústeres, servicios, tareas
- **EKS** — Listar clústeres, ver detalles
- **EC2** — Gestionar instancias, start/stop, sesiones remotas SSH/RDP persistentes
- **S3** — Navegar buckets, listar/descargar objetos
- **API Gateway** — APIs REST & HTTP, integraciones
- **EventBridge** — Reglas, targets, event buses
- **Step Functions** — State machines, diagrama visual
- **CloudFormation** — Stacks, recursos y eventos (solo lectura)
- **CloudWatch** — Logs con caché local, consultas de Logs Insights y dashboards
- **Red y almacenamiento** — VPC, Load Balancers, CloudFront, Route 53, volúmenes EBS, DynamoDB, ECR
- **Mensajería y datos** — SQS, SNS, SES, Glue, Athena, DocumentDB
- **[IA](./aws-ai.md)** — Inventario de SageMaker AI, de solo lectura, con un costo por hora estimado (versión de desarrollo, no está en 2.2.3)
- **Costos** — Cost Explorer por perfil, con lo que cuesta cada lectura

Mira [Integración AWS](./aws.md) para todos los servicios.

### GCP
- **Cómputo** — Cloud Run (start/stop), Cloud Run Jobs (ejecutar + historial), GKE, Compute Engine VMs (start/stop)
- **Base de datos** — Cloud SQL (start/stop), Cloud Spanner (editor SQL), Firestore (explorador de documentos), Memorystore Redis
- **Almacenamiento** — Cloud Storage (explorador + vista previa + descarga), Artifact Registry (paquetes)
- **Serverless** — Cloud Functions (invocar + logs)
- **Mensajería** — Pub/Sub Tópicos, Pub/Sub Suscripciones
- **Seguridad** — Secret Manager (vista previa + importar al Env Manager), Cloud KMS (key rings + claves criptográficas)
- **Analítica** — BigQuery (editor SQL + polling de jobs)
- **Flujos de trabajo** — Cloud Workflows (ejecuciones + visor de definición)
- **Red** — Cloud DNS (zonas + registros), VPC Networks (redes + subnets)
- **Asíncrono** — Cloud Tasks (colas + tareas), Cloud Scheduler (ejecutar/pausar/reanudar)
- **DevOps** — Cloud Build (builds + visor de logs)
- **Observabilidad** — Cloud Monitoring (alert policies + uptime checks), Cloud Logging (panel de consulta interactivo)
- **IAM** — Cuentas de servicio (lista + claves)

### Vercel
- **Proyectos** — Navegar todos los proyectos con framework, estado del último deployment y URL de producción
- **Deployments** — Listar deployments por proyecto, filtrar por destino (production/preview); redeployar, promover y cancelar
- **Logs de Build** — Panel de logs en tiempo real vía SSE con auto-scroll
- **Dominios** — Ver dominios personalizados, estado de verificación DNS y mapeos de rama git
- **Variables de Entorno** — Listar claves de env vars por proyecto (valores nunca expuestos)
- **Funciones** — Inspeccionar funciones serverless y edge en cualquier deployment
- **OAuth** — Autorización con un clic desde el navegador (solo app Electron)

Mira [Integración Vercel](./vercel.md).

### Proxmox VE
- **Inventario** — Clúster y quórum, nodos, VMs QEMU y contenedores LXC, storage, jobs de backup y tareas recientes, en solo lectura con un API token y un certificado TLS fijado
- **Architecture y KUApps** — Nodos, guests y storage como recursos de una aplicación

Mira [Proxmox VE](./proxmox.md).

### Hosts Docker
- **Contenedores** — El Docker o Podman de este equipo, u hosts remotos por SSH o TCP con TLS mutuo: contenedores, proyectos Compose, imágenes, volúmenes y redes, con la configuración, logs y estadísticas de un contenedor
- **Acciones y terminal** — Iniciar, detener, reiniciar, eliminar y limpiar desde la app de escritorio, y una shell en un contenedor en ejecución en la terminal de KUA
- **Inteligencia de logs y Advisor** — Errores recurrentes de los logs en caché de un contenedor, y hallazgos del Advisor de Docker
- **Agentes IA** — Inventario, logs y Advisor por MCP, y acciones que un agente solicita para que las apruebes
- **Architecture y KUApps** — Los contenedores, proyectos Compose, volúmenes y redes de un host como recursos de una aplicación

Mira [Hosts Docker](./docker.md).

### Databases
- **Motores** — MySQL, MariaDB, PostgreSQL, Redis y Valkey, MongoDB, SQLite, DynamoDB y Firestore, directo o por túnel SSH, proxy, SSM o el Cloud SQL Auth Proxy, importados desde AWS o GCP y con inicio de sesión IAM
- **Espacio de trabajo** — Todas las conexiones en un árbol, con tablas, estructuras, diagramas ER, salud y consultas en pestañas
- **Visor de datos y editor SQL** — Navega, filtra y edita filas, y ejecuta SQL, con cada cambio revisado antes de ejecutarse y reversible
- **Advisor y carga** — Chequeos deterministas por motor, y un historial de carga de 30 días registrado localmente
- **Agentes IA** — Un nivel por conexión, desde solo estructura hasta cambios que apruebas en la app de escritorio

Mira [Databases](./databases.md).

## Observabilidad

- **[APM local de aplicaciones](./observability.md)** — Pertenencia confirmada de Lambda y Kubernetes, agregados UTC de 30 minutos, umbrales locales, dependencias manuales y controles de coste sin provisionar recursos cloud.
- **Log intelligence** — Firmas de errores recurrentes en logs de CloudWatch, Kubernetes, GCP y Vercel, desde la caché local.

## Advisor y KUA Applications

- **[Advisor](./advisor.md)** — Revisiones deterministas de buenas prácticas para Kubernetes, AWS, GCP y Vercel, agrupadas en seguridad, infraestructura, arquitectura y desarrollo, con los recursos afectados y el costo de cada escaneo.
- **KUA Applications (KUApps)** — Un espacio de trabajo por aplicación entre clústeres y nubes: Overview, Recursos con el estado de sus señales, Mapa (Canvas y Rutas), Señales, Revisión y un Advisor de producto.

## Agentes de IA y editores

- **[Agentes de IA (MCP)](./ai-agents.md)** — Un servidor MCP local para Claude Code, Codex CLI y otros agentes: perfiles, hallazgos del Advisor, log intelligence y KUA Applications, con cambios a KUApps solo después de que apruebas. **Conectar un agente de IA** lo instala.
- **[VS Code](./vscode.md)** — El estado de KUA, las herramientas MCP para el chat del editor y tus KUA Applications en el editor.

## Plugins

**Plugins/Conexiones** lista los plugins first-party (GitHub CI/CD, Vercel, Proxmox VE, Databases, Docker) con lo que lee y cuesta cada uno, y los activa o desactiva en este equipo.

Con **GitHub CI/CD** activo, cada KUA Application tiene una pestaña **GitHub**. Elige sus repositorios en **Ajustes → Fuentes y sincronización**; KUA los lee con el GitHub CLI (`gh`) autenticado en este equipo y no escribe nada. La pestaña muestra:

- **Deploys** por ambiente, desde los deployments de GitHub. Un repositorio sin deployments usa los workflows cuyo nombre dice deploy o release, y lo indica. Los ambientes de preview no cuentan en las cifras.
- **Workflows** con sus ejecuciones recientes, tasa de éxito y tiempo mediano.
- **Pull requests** abiertos y fusionados, con sus checks, revisiones y tiempo hasta fusionar.
- **Calidad del código**: alertas abiertas de code scanning y la cobertura de tests que Codecov, Coveralls o un check llamado `coverage` publica en la rama principal con el porcentaje en su texto.
- **Personas** que abrieron, fusionaron o revisaron pull requests, o desplegaron.

La pestaña muestra la última semana; **Período de la pestaña GitHub**, en los mismos ajustes, lo amplía a 14 o 30 días. Cada lectura de GitHub cubre una semana (la primera, el período completo), hasta 300 ejecuciones y 300 pull requests terminados por repositorio. Cuando un período tiene más, la pestaña avisa y la siguiente lectura completa la parte más antigua, así el historial termina con todos. De los deployments se leen los últimos 100. Todo lo leído queda en `github-history.sqlite3`, en la carpeta de datos de KUA: lo que GitHub deja de devolver, o una lectura que falla, no lo borra. El historial nunca se borra y no sale de este computador. Las respuestas se guardan cinco minutos.

## Herramientas

- **Port Forwarding** — Tuneles confiables para Services/Pods con resolucion del pod objetivo, estado persistente y auto-reconexion
- **Helm** — Busqueda/instalacion de charts, inventario de releases, desinstalacion y preset de compatibilidad para metrics-server
- **Shell Local** — Terminal integrada para comandos locales
- **Sesiones Remotas Persistentes** — SSH/RDP a EC2 permanece vivo al ocultarse y puede restaurarse desde tabs de sesión
- **Env Manager** — Almacenar y gestionar credenciales/perfiles cloud

## Interfaz

- Diseño nativo en modo oscuro (con opción de modo claro)
- Tablas de recursos ordenables y filtrables
- Panel de terminal multi-tab
- Panel de recursos Kubernetes ajustable
- Notificaciones toast
- Diálogos modales para acciones destructivas
- Barra de estado con información de contexto y namespace

## Opciones de Plataforma: Caché y Almacenamiento

**Ayuda → Opciones** define cada cuánto KUA vuelve a leer datos por su cuenta y muestra cuánto cuesta cada lectura con el valor elegido (lo que se cobra lleva **$**). Los botones de actualizar siempre vuelven a leer, sin importar la opción.

| Opción | Por defecto | Valores | Costo |
|---|---|---|---|
| Actividad de Lambda y Step Functions | 15 min | 5, 15, 30, 60 min | `GetMetricData` de CloudWatch, USD 0.01 por cada 1.000 métricas (fuera de la capa gratuita) |
| KPIs del Resumen de AWS | 15 min | 5, 15, 30, 60 min | `GetMetricData` igual que arriba; las lecturas de CloudTrail y Glue son gratis |
| Conteo de recursos de AWS | 5 min | 1, 5, 15, 30 min | Gratis |
| Costos de AWS (Cost Explorer) | 12 h | 1, 6, 12, 24, 48 h | USD 0.01 por consulta, por perfil; se guarda en disco |
| Auto-actualización de dashboards de CloudWatch | 1 min | 1, 5, 15 min | `GetMetricData` para métricas y alarmas, solo con la auto-actualización activada |
| Límite de ejecución automática de Logs Insights | 1 GB | Preguntar siempre, 256 MB, 1 GB, 5 GB | USD 0.005 por GB leído; las consultas más grandes preguntan antes |

Kubernetes, Google Cloud y Vercel no tienen costo por llamada; sus opciones limitan la carga del clúster y el uso de cuotas de API:

| Proveedor | Opción | Por defecto | Valores | Qué controla |
|---|---|---|---|---|
| Kubernetes | Caché de listas de recursos | 15 s | 5, 15, 30, 60 s | Cuánto tiempo se sirven las tablas desde la memoria de KUA antes de actualizarse en segundo plano (se guardan hasta 2 min, o 4× el valor). Borrar, escalar o editar limpia las listas afectadas |
| Kubernetes | Auto-actualización del Resumen y tendencias | 30 s | En cada auto-refresco, 15 s, 30 s, 1 min, 5 min | Tiempo mínimo entre recargas en segundo plano del Resumen y sus consultas de rango a Prometheus |
| Kubernetes | Descubrimiento de Prometheus | 5 min | 1, 5, 15, 30 min | Cuánto se reutiliza el servicio de Prometheus encontrado en el clúster (encontrarlo lista todos los Services) |
| Google Cloud | Auto-actualización de tablas | 30 s | En cada auto-refresco, 15 s, 30 s, 1 min, 5 min | Tiempo mínimo entre recargas en segundo plano de una tabla de GCP (las APIs de listado tienen cuotas por minuto). El sondeo de historial mantiene su opción por perfil |
| Vercel | Auto-actualización de tablas | 30 s | En cada auto-refresco, 15 s, 30 s, 1 min, 5 min | Tiempo mínimo entre recargas en segundo plano de una tabla de Vercel (la API limita las solicitudes por token) |

**Almacenamiento local** muestra el espacio que usa la carpeta de datos de KUA (`KUA_DATA_DIR` o `~/.kuadashboard`): el total, cada base SQLite (espacio usado, páginas libres y journal WAL), sus tablas con filas y tamaño, cada archivo con su última modificación, el almacenamiento del navegador que usan vistas, filtros y conexiones guardadas, los perfiles con costos de AWS en caché y el espacio libre en disco. Solo lee; no cambia nada.

**Restaurar valores por defecto** vuelve todas las opciones a su valor inicial, salvo el idioma.
