---
type: added
---

- **Agent changes on SQLite files (#549, level 3):** on Pro and Team, an agent requests one INSERT, UPDATE or DELETE on a SQLite file with `preview_database_change`. It is rehearsed and rolled back, triggers included, and the person approves it under Requests, as on PostgreSQL. KUA copies the file before applying the change or its undo. A change aborts if its rows changed since the request. Only connections that allow changes to their file can apply one.

<!-- es -->

- **Cambios de agentes en archivos SQLite (#549, nivel 3):** en Pro y Team, un agente pide un INSERT, UPDATE o DELETE sobre un archivo SQLite con `preview_database_change`. Se ensaya y se revierte, triggers incluidos, y la persona lo aprueba en Solicitudes, como en PostgreSQL. KUA copia el archivo antes de aplicar el cambio o su deshacer. Un cambio se cancela si sus filas cambiaron desde la solicitud. Solo las conexiones que permiten cambios en su archivo pueden aplicarlo.
