---
type: added
---

- **Firestore documents for agents (#550, level 2):** on Pro and Team, `read_firestore_documents` reads documents of a Firestore connection. It gets one by path, queries one collection or a collection group with filters, order, selected fields and a limit (at most 100, with a cursor for the next page), counts matches without reading them, or lists a document's subcollections. Sensitive field names come back masked, nested ones too. Google bills each document read ($0.03 per 100,000): every answer and the audit log carry the reads and their cost.

<!-- es -->

- **Documentos de Firestore para agentes (#550, nivel 2):** en Pro y Team, `read_firestore_documents` lee documentos de una conexión Firestore. Trae uno por su ruta, consulta una colección o un grupo de colecciones con filtros, orden, campos elegidos y un límite (como mucho 100, con un cursor para la página siguiente), cuenta coincidencias sin leerlas o lista las subcolecciones de un documento. Los nombres de campo sensibles vuelven enmascarados, también los anidados. Google cobra cada lectura de documento ($0,03 por 100.000): cada respuesta y el registro de auditoría llevan las lecturas y su costo.
