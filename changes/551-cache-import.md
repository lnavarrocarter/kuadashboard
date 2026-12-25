---
type: added
---

- **Import ElastiCache, MemoryDB and Memorystore (#551):** a Redis connection can be filled from an AWS profile's ElastiCache caches (node-based and serverless, Redis OSS and Valkey) and MemoryDB clusters, or from a GCP profile's Memorystore for Redis instances, with free list calls. KUA fills the endpoint, port, cluster mode and TLS (Memorystore with its own CA) and says whether the cache wants an AUTH token or an ACL user; it never reads either.

<!-- es -->

- **Importar ElastiCache, MemoryDB y Memorystore (#551):** una conexión Redis puede rellenarse desde las cachés ElastiCache de un perfil de AWS (por nodos y serverless, Redis OSS y Valkey) y sus clústeres MemoryDB, o desde las instancias de Memorystore for Redis de un perfil de GCP, con llamadas de listado gratuitas. KUA rellena el endpoint, el puerto, el modo cluster y TLS (Memorystore con su propia CA) y dice si la caché pide un token AUTH o un usuario ACL; nunca lee ninguno de los dos.
