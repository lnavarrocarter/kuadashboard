---
type: added
---

- **Cloud Run health:** KUApps evaluates the 5xx rate and p95 latency of Cloud Run services against two new application thresholds (5% and 1,000 ms by default) and shows their requests, 5xx errors and latency in Signals. Periods with requests and no 5xx are now stored as zero errors, so a service needs one collection after updating before it can be reported healthy. Breaches appear in the application's issues; a service without traffic stays unknown.

<!-- es -->

- **Salud de Cloud Run:** KUApps evalúa la tasa 5xx y la latencia p95 de los servicios Cloud Run contra dos umbrales nuevos de la aplicación (5 % y 1.000 ms por defecto) y muestra sus solicitudes, errores 5xx y latencia en Señales. Los períodos con solicitudes y sin 5xx ahora se guardan como cero errores, así que un servicio necesita una recolección después de actualizar para poder figurar como sano. Los incumplimientos aparecen en los problemas de la aplicación; un servicio sin tráfico queda como desconocido.
