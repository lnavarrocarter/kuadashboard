---
type: added
---

- **KUApps cache the logs of attached resources (#356):** attaching resources from the resource finder, or from an agent's `resources.attach`, can start caching their logs: Lambda, GCP Cloud Run and Functions, Vercel and Kubernetes workloads. A checkbox, on by default, shows how many log groups, the first load (last 24 hours) and the cost before attaching. Pro and Team also refresh them at the plan's minimum interval; Free loads them once. The first load runs as a task in the task manager, with its cost. Detaching the resource or deleting the application stops the refresh, unless another application uses the same group. Nothing starts when the cache is full. The new-application form remembers whether the application caches logs. The per-resource log cache of an application now covers CloudWatch and Kubernetes too.

<!-- es -->

- **KUApps cachea los logs de los recursos adjuntos (#356):** al adjuntar recursos desde el buscador de recursos, o con `resources.attach` desde un agente, sus logs pueden empezar a cachearse: Lambda, Cloud Run y Functions de GCP, Vercel y workloads de Kubernetes. Una casilla, marcada por defecto, muestra cuántos grupos de logs, la primera carga (últimas 24 horas) y el costo antes de adjuntar. Pro y Team además los actualizan con el intervalo mínimo del plan; Free los carga una vez. La primera carga corre como tarea en el gestor de tareas, con su costo. Quitar el recurso o borrar la aplicación detiene la actualización, salvo que otra aplicación use el mismo grupo. Con la caché llena no se activa nada. El formulario de nueva aplicación guarda si la aplicación cachea logs. La caché de logs por recurso de una aplicación ahora también cubre CloudWatch y Kubernetes.
