---
type: added
---

- **Cloud SQL Auth Proxy (#551):** a MySQL or PostgreSQL connection can reach Cloud SQL through Google's `cloud-sql-proxy` by the instance's connection name, with a GCP profile KUA already has: no authorized network, client certificate or CA. The proxy runs on 127.0.0.1 only while the connection is in use. Its token goes in its environment and is renewed every 45 minutes. With GCP IAM sign-in the proxy signs in for KUA. System tools lists the proxy, and errors say when it is missing or the profile lacks `roles/cloudsql.client`.

<!-- es -->

- **Cloud SQL Auth Proxy (#551):** una conexión MySQL o PostgreSQL puede llegar a Cloud SQL a través del `cloud-sql-proxy` de Google por el nombre de conexión de la instancia, con un perfil de GCP que KUA ya tiene: sin redes autorizadas, certificado de cliente ni CA. El proxy corre en 127.0.0.1 solo mientras se usa la conexión. Su token va en su entorno y se renueva cada 45 minutos. Con inicio de sesión GCP IAM el proxy inicia sesión por KUA. Herramientas del sistema lista el proxy, y los errores dicen cuándo falta o cuándo al perfil le falta `roles/cloudsql.client`.
