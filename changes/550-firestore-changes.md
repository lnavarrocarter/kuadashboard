---
type: added
---

- **Approved Firestore changes (#550, level 3):** on Pro and Team, an agent proposes one `createDocument`, `updateDocument` (set, remove or increment field paths) or `deleteDocument` on a Firestore connection. KUA reads the document with the connection's new write profile and shows it before and as it will be written, masked, with the estimated cost. A person approves it in the desktop app. Firestore writes only if the document still has the update time that was shown, so a document written in between aborts the change, and each applied change can be undone. Google bills about $0.0000015 a change; the emulator is free.

<!-- es -->

- **Cambios aprobados en Firestore (#550, nivel 3):** en Pro y Team, un agente propone un `createDocument`, `updateDocument` (fijar, quitar o incrementar rutas de campo) o `deleteDocument` en una conexión Firestore. KUA lee el documento con el nuevo perfil de escritura de la conexión y lo muestra antes y como lo escribirá, enmascarado, con el costo estimado. Una persona lo aprueba en la app de escritorio. Firestore solo escribe si el documento conserva la hora de actualización mostrada, así que un documento escrito entremedio aborta el cambio, y cada cambio aplicado se puede deshacer. Google cobra unos $0,0000015 por cambio; el emulador es gratis.
