---
type: added
---

- **The Logs tab shows the cache state of each resource and reads from the cache (#358):** every resource with logs says whether it is cached (events, window, last update and last error), why it has none (logging not enabled, no log group, not evaluated), or offers to find where an AWS resource logs, with free control-plane reads. With cached logs the tab reads them from the local cache and makes no cloud call; Step Functions, API Gateway, RDS, EKS, EC2, GCE and GKE logs are read from the cache. The "logs not cached" finding caches the logs of its resources from where it is shown, after the estimate and its cost.

<!-- es -->

- **La pestaña Logs muestra el estado de caché de cada recurso y lee desde la caché (#358):** cada recurso con logs dice si está en caché (eventos, ventana, última actualización y último error), por qué no tiene (logs no habilitados, sin grupo de logs, no evaluado), u ofrece buscar dónde registra logs un recurso AWS, con lecturas sin costo. Con logs en caché, la pestaña los lee desde la caché local sin llamar a la nube; los logs de Step Functions, API Gateway, RDS, EKS, EC2, GCE y GKE se leen desde la caché. El hallazgo "logs sin caché" cachea los logs de sus recursos desde donde se muestra, después de la estimación y su costo.
