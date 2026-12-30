---
type: added
---

- **SageMaker AI in the AWS Advisor (#216):** the Advisor, and the `aws_advisor` tool of AI agents, review notebooks with root or direct internet access, domains outside VPC only mode, notebooks and domains without a KMS key of your own, Studio apps without recent user activity, endpoints on one instance without auto scaling, data capture turned off and repeated training failures. It uses calls without charge, and says what it could not check instead of passing it. Endpoints without invocations are not evaluated yet: that metric is billed.

<!-- es -->

- **SageMaker AI en el Advisor de AWS (#216):** el Advisor, y la herramienta `aws_advisor` de los agentes de IA, revisan notebooks con acceso root o directo a internet, dominios fuera del modo solo VPC, notebooks y dominios sin una clave KMS propia, apps de Studio sin actividad reciente del usuario, endpoints con una sola instancia sin escalado automático, captura de datos desactivada y fallos repetidos de entrenamiento. Usa llamadas sin costo, y dice lo que no pudo revisar en vez de darlo por aprobado. Los endpoints sin invocaciones todavía no se evalúan: esa métrica se cobra.
