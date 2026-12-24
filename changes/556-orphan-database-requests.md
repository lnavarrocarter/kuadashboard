---
type: fixed
---

- **Deleting a database connection no longer leaves its requests waiting (#556):** deleting a connection cancels its pending change requests (new status *cancelled*, recorded in the audit log), so the **Databases → Requests** badge drops at once; the confirmation says how many will be cancelled. Requests left by connections deleted before this fix stop counting as pending by themselves. A request whose connection is gone can no longer be approved, from the UI or by an agent. The connection's workload history, the undo of its changes and viewer edits, and its cached structure are deleted with it.

<!-- es -->

- **Eliminar una conexión de base de datos ya no deja sus solicitudes en espera (#556):** eliminar una conexión cancela sus solicitudes de cambio pendientes (nuevo estado *cancelado*, registrado en el audit log), así que el badge de **Databases → Solicitudes** baja de inmediato; la confirmación dice cuántas se cancelarán. Las solicitudes que dejaron conexiones eliminadas antes de este arreglo dejan de contar como pendientes solas. Una solicitud cuya conexión ya no existe no se puede aprobar, ni desde la UI ni por un agente. El historial de carga de la conexión, el deshacer de sus cambios y de las ediciones del visor, y su estructura en caché se borran con ella.
