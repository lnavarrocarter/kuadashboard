---
type: added
---

- **Import Cloud SQL and sign in with GCP IAM (#551):** the connect dialog's Import from GCP lists a GCP profile's Cloud SQL instances (free `instances.list`) and fills the address, port, group and the instance's own CA, verified as `verify-ca` because Cloud SQL certificates name the instance. MySQL and PostgreSQL connections can sign in with GCP IAM, using the profile's access token as the password of an IAM database user, always over TLS. A refused sign-in says which role and user setup are missing.

<!-- es -->

- **Importar Cloud SQL e iniciar sesión con GCP IAM (#551):** Importar desde GCP, en el diálogo de conexión, lista las instancias de Cloud SQL de un perfil de GCP (`instances.list`, gratuito) y rellena la dirección, el puerto, el grupo y la CA propia de la instancia, verificada en modo `verify-ca` porque los certificados de Cloud SQL nombran la instancia. Las conexiones MySQL y PostgreSQL pueden iniciar sesión con GCP IAM, usando el token de acceso del perfil como contraseña de un usuario IAM de la base, siempre sobre TLS. Si se rechaza el inicio de sesión, el error dice qué rol y qué configuración del usuario faltan.
