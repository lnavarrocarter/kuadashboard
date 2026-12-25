---
type: added
---

- **MongoDB documents for agents (#548, level 2):** on Pro and Team, an agent reads documents of one collection with `find_documents`: a filter, projection, sort and limit, or a read-only pipeline. Answers come in Extended JSON and are cut to a size. Sensitive fields are masked, and agents may not filter or sort by them. The connection can limit which databases agents read and name more fields to mask. Writes, `$out`, `$merge`, `$lookup`, JavaScript and the system databases are refused, and every read is audited.

<!-- es -->

- **Documentos MongoDB para agentes (#548, nivel 2):** en Pro y Team, un agente lee documentos de una colección con `find_documents`: un filtro, proyección, orden y límite, o un pipeline de solo lectura. Las respuestas vienen en Extended JSON y se cortan a un tamaño. Los campos sensibles se enmascaran, y los agentes no pueden filtrar ni ordenar por ellos. La conexión puede limitar qué bases leen los agentes y nombrar más campos a enmascarar. Se rechazan las escrituras, `$out`, `$merge`, `$lookup`, JavaScript y las bases del sistema, y cada lectura queda auditada.
