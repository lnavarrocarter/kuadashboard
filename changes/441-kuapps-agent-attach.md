---
type: fixed
---

- **KUApps from AI agents (#441):** `resources.attach` accepts the names KUA itself returns and agents commonly use: CloudFormation types (`AWS::Lambda::Function`), `elbv2`, `alb` or `nlb` for load balancers, and any case. An AWS resource given only by its ARN takes its type from the ARN. ECR repositories, ACM certificates and WAFv2 web ACLs can be attached to an application. They join only when attached explicitly: linking a view that shows them does not import them. `get_architecture_graph` returns the account of AWS nodes that the view did not store, taken from the registry or the ARN.

<!-- es -->

- **KUApps desde agentes de IA (#441):** `resources.attach` acepta los nombres que el propio KUA devuelve y que los agentes suelen usar: tipos de CloudFormation (`AWS::Lambda::Function`), `elbv2`, `alb` o `nlb` para load balancers, y cualquier combinación de mayúsculas. Un recurso AWS indicado solo con su ARN toma el tipo del ARN. Los repositorios ECR, certificados ACM y web ACLs de WAFv2 se pueden adjuntar a una aplicación. Solo entran si se adjuntan explícitamente: enlazar una vista que los muestra no los importa. `get_architecture_graph` devuelve la cuenta de los nodos AWS que la vista no guardó, tomada del registro o del ARN.
