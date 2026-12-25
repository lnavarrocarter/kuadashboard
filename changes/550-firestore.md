---
type: added
---

- **Firestore connections (#550, level 1):** the Databases tab connects a Firestore database of a GCP profile KUA already has, from Profiles or gcloud, with no new credentials. For local work it can also use the Firestore emulator on this computer. The view shows the database settings (location, edition, point-in-time recovery, delete protection), its root collections, composite indexes and TTL policies, and never reads a document. The advisor checks PITR, delete protection, indexes that need repair, are still building or are redundant, the composite index limit, and TTL policies. Root collections cost one billed document read per page (about $0.0000003), shown with each read. The other reads use the Admin API, which Google's pricing does not list as billed.

<!-- es -->

- **Conexiones Firestore (#550, nivel 1):** la pestaña Databases conecta una base Firestore de un perfil GCP que KUA ya tiene, de Perfiles o de gcloud, sin credenciales nuevas. Para trabajo local también puede usar el emulador de Firestore en este equipo. La vista muestra la configuración de la base (ubicación, edición, recuperación a un punto en el tiempo, protección contra borrado), sus colecciones raíz, índices compuestos y políticas TTL, y nunca lee un documento. El asesor revisa PITR, la protección contra borrado, índices que necesitan reparación, siguen en construcción o son redundantes, el límite de índices compuestos y las políticas TTL. Las colecciones raíz cuestan una lectura de documento facturada por página (unos $0,0000003), que se muestra en cada lectura. Las demás lecturas usan la Admin API, que la tarifa de Google no lista como facturable.
