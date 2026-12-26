---
type: added
---

- **ElastiCache and MemoryDB IAM sign-in (#551):** a Redis or Valkey connection to ElastiCache (node-based or serverless) or MemoryDB can sign in with AWS IAM instead of a password. For each session KUA signs a 15-minute token with an AWS profile it already has, at no cost and never stored, and TLS stays on. The approved changes' write user gets its own token. Importing a cache from AWS fills in its name, kind, profile and region. When the cache refuses the sign-in, the error says what to check: `elasticache:Connect`, an IAM-enabled user, and the clock.

<!-- es -->

- **Inicio de sesión con IAM en ElastiCache y MemoryDB (#551):** una conexión Redis o Valkey a ElastiCache (por nodos o serverless) o a MemoryDB puede iniciar sesión con AWS IAM en vez de una contraseña. En cada sesión KUA firma un token de 15 minutos con un perfil AWS que ya tiene, sin costo y sin guardarlo, y TLS sigue activo. El usuario de escritura de los cambios aprobados recibe su propio token. Al importar una caché desde AWS se rellenan su nombre, tipo, perfil y región. Si la caché rechaza el inicio de sesión, el error dice qué revisar: `elasticache:Connect`, un usuario con IAM habilitado y el reloj.
