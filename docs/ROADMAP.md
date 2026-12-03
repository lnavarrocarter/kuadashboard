# 🗺️ KuaDashboard — Roadmap del Producto

> **Versión actual:** v2.1.0
> **Última actualización:** 2026-12-03

---

## 🌟 Visión

**KUA (Know Unified Administration)** aspira a ser el panel de control universal open source para la administración de infraestructura cloud-native. No una consola más, sino el **único punto de entrada** donde confluyen todos los entornos — Kubernetes, AWS, GCP, Vercel y los que vengan — con capacidades de observación, operación y automatización.

> "Un solo lugar para conocer y operar toda tu infraestructura distribuida."

## Dirección de Producto — KUA Application

Observabilidad y Architecture convergerán alrededor de una **KUA Application**: una aplicación, entorno y perfil con recursos, relaciones, evidencia, telemetría y trazas compartidos. El proyecto no representa una cuenta cloud completa; representa el límite de una aplicación que puede extenderse por AWS, GCP, Vercel y Kubernetes.

La implementación será incremental. APM seguirá siendo la fuente canónica de la aplicación operable y Architecture será inicialmente una vista versionada enlazada a ella. No se moverán métricas, cursores ni payloads de trazas al documento del grafo.

El plan técnico completo está en [KUA Unified Management Plan](./architecture/kua-unified-management-plan.md).

### Avance v1.14.0 — recursos compartidos

- El análisis AWS tolera aplicaciones mixtas con Kubernetes y limita las lecturas ASL a recursos AWS.
- La membresía de recursos observables se proyecta automáticamente entre APM y Architecture en ambos sentidos, preservando identidades y evitando duplicados.
- SAM serverless se normaliza como Lambda/Step Functions y el alcance AWS se recupera desde los recursos del preview cuando falta en el catálogo.
- El registro compartido sigue siendo la identidad de correlación; métricas, cursores y trazas permanecen en sus almacenes especializados.

### Avance v1.14.1 — compatibilidad serverless heredada

- La reconciliación Architecture/APM tolera nodos AWS históricos sin `provider` y deriva cuenta/región desde ARN para mantener una identidad compartida sin duplicados.

### Estado al 2026-12-03

La última versión publicada es **v2.1.0**: agente de host y APM para Linux y Windows (#373–#378, #380), trazas de Java, Python, Node.js y navegador (#381, #414), mapa de dependencias (#379), llamadas a bases de datos enlazadas por dirección (#463), endpoints públicos en el Advisor (#208) y el intercambio OAuth alojado de Vercel (#389). Siguen abiertos SQL Server en el agente (#464), la rotación del secreto de Vercel (#362) y la validación manual del servicio del agente en Arch/Omarchy y Windows (#377, #378).

### Estado al 2026-11-06

La última versión publicada es **v2.0.0**. Lo fusionado después de esa etiqueta está en desarrollo: no implica que el instalador publicado lo incluya. El [changelog](./changelog.md) distingue `Unreleased` de las versiones publicadas.

- **Logs, CloudFormation y Advisor:** existen caché e inteligencia de logs, fuentes Kubernetes/GCP/Vercel, actualización programada y operaciones CloudFormation con guardas. Siguen pendientes el diagnóstico asistido (#93) y la caché automática por aplicación (#359).
- **KUApps:** registro y evidencia compartidos, coordinador de revisión, tareas con historial y costo por ejecución están en `main`. Falta documentar la medición real de #325/#331.
- **Editor y agentes:** extensión de VS Code, plugin de Claude Code y paquete de Claude Desktop en `main`; publicación en registros pendiente (#304). Consultas MCP de solo lectura por defecto, con cambios de aplicación opcionales y controlados.
- **Proxmox:** plugin de inventario de solo lectura en `main`, pendiente de validación real en PVE 8 (#195) y de publicación. Productos, recetas y operaciones siguen en #345.
- **Costos:** AWS Overview ya integra costos y previsión de Cost Explorer; no es una funcionalidad futura. El registro de uso de KUA es una estimación separada de la factura cloud.
- **Siguiente entrega:** resolver #355, proteger los nombres de la API local (#361), validar Windows y revisar la validación de release. La release no está publicada.

---

## 📦 Corto Plazo — v1.10 → v2.0 (Q3 2026)

Mejoras incrementales sobre la base actual, priorizando madurez y cobertura.

### Proveedores Cloud
| Feature | Prioridad | Esfuerzo |
|---|---|---|
| **Azure** — módulo inicial (VMs, AKS, Blob Storage) | Alta | 3-4 sprints |
| **DigitalOcean** — módulo básico (Droplets, K8s, Spaces) | Media | 2 sprints |
| **AWS RDS** — modal de detalle completo (ya empezado) | Alta | 1 sprint |
| **GCP** — completar servicios faltantes (Dataflow, Dataproc, Bigtable) | Media | 2 sprints |

### Kubernetes
| Feature | Prioridad | Esfuerzo |
|---|---|---|
| **Custom Resource Definitions (CRD)** — exploración y edición de recursos personalizados | Alta | 2 sprints |
| **Pod resource graphs** — CPU/memory timeline en panel de detalle | Media | 1 sprint |
| **Network policies** — visor y editor visual | Media | 2 sprints |
| **ArgoCD integración** — ver aplicaciones y sincronización | Media | 2 sprints |

### UX / Calidad de Vida
| Feature | Prioridad | Esfuerzo |
|---|---|---|
| **KUA Application** — unir APM y Architecture con recursos, relaciones, evidencia y telemetría compartidos | Alta | v1.12 → v2.0 |
| **Dashboard home page** — resumen cross-provider con widgets configurables | Alta | 3 sprints |
| **Multi-ventana / tabs** — abrir vistas en ventanas separadas | Media | 2 sprints |
| **Keyboard shortcuts** — navegación completa por teclado | Baja | 1 sprint |
| **Filtros guardados** — presets de filtros por namespace/región | Baja | 1 sprint |

### Infraestructura
| Feature | Prioridad | Esfuerzo |
|---|---|---|
| **Migración a TypeScript** en backend (routes/) | Media | 3 sprints |
| **Tests** — más de 2.700 pruebas en CI; ampliar cobertura de integración y Windows | Alta | Continuo |
| **CI/CD** — tests, docs y empaquetado en PR; extender la validación a Windows y releases | Alta | 1 sprint |
| **Docker Compose** — entorno dev listo con docker | Baja | 1 sprint |

---

## 🚀 Mediano Plazo — v2.0 → v3.0 (Q4 2026 — Q1 2027)

Features transformacionales que agregan capacidades no existentes hoy.

### ⚡ Automatización Inteligente
| Feature | Descripción |
|---|---|
| **Runbooks automatizados** | Secuencias de acciones guionadas (ej: "drenar nodo + cordon + reemplazar pod") |
| **Webhook receiver** | Endpoint para recibir alerts de AWS/GCP/K8s y gatillar acciones |
| **Scheduled actions** | Programar start/stop de instancias, escalado, backups |
| **Planificación, costos e IaC** | Diseñar recursos desde KUApps, estimar costos, generar Terraform/OpenTofu y aplicar cambios con revisión controlada. Ver [KUA Provisioning and Control Plan](./architecture/provisioning-and-control-plan.md). |

### Gestión Unificada de Aplicaciones

| Feature | Entrega |
|---|---|
| **Architecture sync apply** | Completar sincronización autoritativa CloudFormation con revisión atómica y ciclo stale |
| **Vínculo APM ↔ Architecture** | Asociar aplicaciones APM existentes con vistas Architecture sin duplicar recursos |
| **Registro compartido** | Unificar identidad, lineage y decisiones de relaciones; mantener telemetría en su almacenamiento especializado |
| **Overlays operativos** | Mostrar salud, frescura, métricas, trazas, deployments y hallazgos dentro del diagrama |
| **Adaptadores multi-cloud** | Extender el mismo contrato a Kubernetes, GCP y Vercel con capacidades declaradas |
| **Control center** | Operar recursos vivos desde la KUA Application: editar, prender, apagar, escalar, desactivar y eliminar con guardrails y auditoría |

### 💰 FinOps y Costos
| Feature | Descripción |
|---|---|
| **AWS Cost Explorer** | Costos y previsión ya disponibles en Overview; ampliar desglose y visualización |
| **GCP Billing** | Reportes de costo desde BigQuery export |
| **Kubecost/K8s cost** | Costo por namespace, deployment, pod |
| **Budget alerts** | Notificaciones visuales cuando se excede presupuesto |

### 👥 Multi-usuario y Equipos
| Feature | Descripción |
|---|---|
| **Autenticación local + OAuth** | Login con Google/GitHub/Azure AD |
| **RBAC interno** | Permisos por usuario/rol sobre providers y recursos |
| **Compartir sesiones** | Compartir enlace temporal a una vista (read-only) |
| **Audit log centralizado** | Vista de acciones de todos los usuarios |

### 🔌 Extensibilidad
| Feature | Descripción |
|---|---|
| **Plugin system** | Cargar módulos externos como providers nuevos |
| **API pública REST/WebSocket** | Documentación OpenAPI para integraciones externas |
| **CLI companion** | Herramienta de línea de comandos para operaciones rápidas |

---

## 🌌 Largo Plazo — v3.0+ (2027+)

La visión ambiciosa del producto.

### Proveedores y Stack Completo
- **Multi-cloud completo**: AWS, GCP, Azure, Oracle Cloud, DigitalOcean, Linode, Vercel, Cloudflare
- **On-premise**: ampliar Proxmox más allá del inventario de solo lectura (#345); evaluar vCenter/ESXi y OpenStack
- **GitOps**: Integración directa con ArgoCD, FluxCD, GitLab CI
- **Service Mesh**: Istio, Linkerd — visualización de malla

### IA y Automatización Inteligente
- **Asistente conversacional** integrado con Bedrock/Llama — "muéstrame los pods con errores en prod"
- **Análisis predictivo** — detectar patrones anómalos antes de que sean incidentes
- **Generación de runbooks** automáticos desde logs de incidentes

### Observabilidad Unificada
- **Métricas, logs y traces** en un solo panel (reemplazar consolas separadas)
- **Distributed tracing** — correlación entre servicios multi-cloud
- **SLI/SLO tracking** — dashboards de confiabilidad por servicio

### Colaboración
- **Multi-sesión en tiempo real** — variant-style colaborativo
- **Comentarios y anotaciones** sobre recursos
- **Incident response** — flujo de detección → diagnóstico → resolución

---

## 📊 Métricas de Éxito

| Métrica | Objetivo v2.0 | Objetivo v3.0 |
|---|---|---|
| **Proveedores cloud** | 5+ | 10+ |
| **Tests automatizados** | 500+ | 2000+ |
| **Estrellas GitHub** | 200+ | 1000+ |
| **Contribuidores** | 10+ | 50+ |
| **Descargas/app** | 5,000+ | 50,000+ |
| **Tiempo entre releases** | 2-3 semanas | 1-2 semanas |
| **Disponibilidad API** | 99.9% | 99.99% |
| **Soporte de idiomas** | 2 (EN/ES) | 5+ (EN, ES, PT, FR, DE) |

---

## 📋 Notas del Proceso

- Las prioridades pueden cambiar según feedback de usuarios y tendencias del mercado.
- Cada release sigue el flujo: **Feature freeze → QA → Beta → RC → Release**.
- El changelog completo se mantiene en [`docs/changelog.md`](./changelog.md).
- Este roadmap se revisa y actualiza al inicio de cada ciclo (cada 2-3 releases).

---

> **¿Feedback o sugerencias?** Abre un issue en [github.com/lnavarrocarter/kuadashboard](https://github.com/lnavarrocarter/kuadashboard)
