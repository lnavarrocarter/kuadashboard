---
type: added
---

- **Agent changes on DynamoDB (#550, level 3):** on Pro and Team, an agent requests one `putItem` (a new item), `updateItem` or `deleteItem` by key with `preview_database_change`. The person approves it under Requests, where the request shows the item before and after, masked, and its estimated AWS cost. It runs with the connection's write profile, a separate AWS profile, and writes only if the item still holds exactly what was shown. Each change can be undone. Changes are billed by AWS: on demand, $0.625 per million write units. The connection's Overview now offers levels 2 and 3, which only the dialog did before.

<!-- es -->

- **Cambios de agentes en DynamoDB (#550, nivel 3):** en Pro y Team, un agente pide un `putItem` (un ítem nuevo), un `updateItem` o un `deleteItem` por clave con `preview_database_change`. La persona lo aprueba en Solicitudes, donde la solicitud muestra el ítem antes y después, enmascarado, y su costo estimado en AWS. Se ejecuta con el perfil de escritura de la conexión, un perfil de AWS aparte, y solo escribe si el ítem sigue teniendo exactamente lo que se mostró. Cada cambio se puede deshacer. AWS cobra los cambios: bajo demanda, $0,625 por millón de unidades de escritura. El Resumen de la conexión ahora ofrece los niveles 2 y 3, que antes solo ofrecía el diálogo.
