---
type: added
---

- **MongoDB changes from agents (#548, level 3):** on Pro and Team, an agent requests one `insertOne`, or one `updateOne` (`$set`, `$unset`, `$inc`) or `deleteOne` by `_id`, with `preview_database_change`. The request shows the document before and after, with sensitive fields masked, and waits in Databases → Requests until a person approves it in the desktop app. It then runs with the connection's write user, only on the exact document that was shown: a document changed in between aborts it. Each applied change can be undone. MongoDB connections now take a write user, and their view has the Requests section.

<!-- es -->

- **Cambios en MongoDB desde agentes (#548, nivel 3):** en Pro y Team, un agente pide con `preview_database_change` un `insertOne`, o un `updateOne` (`$set`, `$unset`, `$inc`) o `deleteOne` por `_id`. La solicitud muestra el documento antes y después, con los campos sensibles enmascarados, y espera en Databases → Solicitudes hasta que una persona la aprueba en la app de escritorio. Entonces se ejecuta con el usuario de escritura de la conexión, solo sobre el documento exacto que se mostró: si el documento cambió entretanto, se aborta. Cada cambio aplicado se puede deshacer. Las conexiones MongoDB ahora aceptan un usuario de escritura, y su vista tiene la sección Solicitudes.
