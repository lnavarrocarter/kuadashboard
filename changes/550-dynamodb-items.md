---
type: added
---

- **DynamoDB items for agents (#550, level 2):** on Pro and Team, an agent reads items of one table with `read_dynamodb_items`: one item by key, one partition with a query (an index can be used), or a scan. KUA builds the request, reads at most 100 items and one page, and masks sensitive attributes. These reads are billed by AWS, so each answer and the audit log show the read units DynamoDB consumed and their cost: $0.125 per million on demand, or a provisioned table's own capacity. DynamoDB Local costs nothing. The connection can name more attributes to mask.

<!-- es -->

- **Ítems DynamoDB para agentes (#550, nivel 2):** en Pro y Team, un agente lee ítems de una tabla con `read_dynamodb_items`: un ítem por su clave, una partición con una query (se puede usar un índice) o un scan. KUA arma la petición, lee como mucho 100 ítems y una página, y enmascara los atributos sensibles. AWS cobra estas lecturas, así que cada respuesta y el registro de auditoría muestran las unidades de lectura que consumió DynamoDB y su costo: $0,125 por millón bajo demanda, o la capacidad propia de una tabla aprovisionada. DynamoDB Local no cuesta nada. La conexión puede nombrar más atributos a enmascarar.
