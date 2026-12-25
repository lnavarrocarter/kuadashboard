---
type: added
---

- **Import RDS and Aurora, and sign in with IAM (#551):** the connect dialog's Import from AWS lists the RDS instances and Aurora or DocumentDB clusters of an AWS profile in a region, with free Describe calls. Picking one fills the engine, host, port, database, name, group and TLS. MySQL, MariaDB and PostgreSQL connections can sign in with AWS IAM: KUA signs a 15-minute token per session with the profile instead of storing a password, always over TLS, verified with Amazon's RDS certificate bundle, which KUA now ships. A refused token says the profile needs `rds-db:connect` and how to set the user up for IAM.

<!-- es -->

- **Importar RDS y Aurora, e iniciar sesión con IAM (#551):** Importar desde AWS, en el diálogo de conexión, lista las instancias RDS y los clústeres Aurora o DocumentDB de un perfil de AWS en una región, con llamadas Describe gratuitas. Al elegir una, se rellenan el motor, el host, el puerto, la base, el nombre, el grupo y TLS. Las conexiones MySQL, MariaDB y PostgreSQL pueden iniciar sesión con AWS IAM: KUA firma con el perfil un token de 15 minutos por sesión en vez de guardar una contraseña, siempre sobre TLS, verificado con el bundle de certificados RDS de Amazon, que KUA ahora incluye. Si se rechaza el token, el error dice que el perfil necesita `rds-db:connect` y cómo preparar el usuario para IAM.
