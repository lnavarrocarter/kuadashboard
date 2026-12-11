---
type: added
---

- **KUApps know where more resources log (#357):** when caching starts, KUA reads where each AWS resource writes its logs from its configuration, with free control-plane reads. Lambda (its own log group), ECS (the `awslogs` group of the task definition, Container Insights for clusters), Step Functions, API Gateway (access and execution logs), EventBridge (rules that send to CloudWatch Logs), RDS (exported logs), EKS (control plane) and EC2 (groups named after the instance) are covered. GCE instances and GKE clusters are read from Cloud Logging. What is read is kept on the resource; a resource without logs says "logging not enabled", and one KUA cannot read is "not evaluated" without affecting the rest. The CloudWatch Logs view links groups to applications with scopes too.

<!-- es -->

- **KUApps sabe dónde registran logs más recursos (#357):** al empezar a cachear, KUA lee de la configuración de cada recurso AWS dónde escribe sus logs, con lecturas sin costo. Se cubren Lambda (su propio grupo), ECS (el grupo `awslogs` de la task definition y Container Insights para clusters), Step Functions, API Gateway (logs de acceso y de ejecución), EventBridge (reglas que envían a CloudWatch Logs), RDS (logs exportados), EKS (plano de control) y EC2 (grupos con el id de la instancia). Las instancias de GCE y los clusters de GKE se leen de Cloud Logging. Lo leído queda guardado en el recurso; un recurso sin logs dice "logging not enabled" y uno que KUA no puede leer queda "no evaluado" sin afectar al resto. La vista de CloudWatch Logs también vincula grupos con aplicaciones que usan alcances.
