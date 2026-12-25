---
type: added
---

- **Workload history for Redis, Valkey and MongoDB (#603):** **Record workload** in the advisor now works for these connections. Every 5 minutes, while KUA is open, it keeps only counters and names, never a key, value or document. For Redis and Valkey that is `INFO`, with calls and time per command; a Redis Cluster adds up its masters. For MongoDB it is `serverStatus`, plus `top` for operations and time per collection. The advisor shows the load: commands or operations per second, the hit rate, keys evicted, documents examined per document returned, and commands or collections by time. It adds checks over the window: evictions, a low hit rate, slow commands, many documents examined per document returned, a collection that takes most of the time, and server restarts.

<!-- es -->

- **Historial de carga para Redis, Valkey y MongoDB (#603):** **Registrar carga** del asesor funciona ahora en estas conexiones. Cada 5 minutos, mientras KUA está abierto, guarda solo contadores y nombres, nunca una clave, un valor ni un documento. En Redis y Valkey son los de `INFO`, con las llamadas y el tiempo de cada comando; Redis Cluster suma sus masters. En MongoDB son los de `serverStatus`, más `top` para las operaciones y el tiempo de cada colección. El asesor muestra la carga: comandos u operaciones por segundo, tasa de aciertos, claves desalojadas, documentos examinados por cada devuelto, y comandos o colecciones por tiempo. Añade revisiones sobre la ventana: desalojos, tasa de aciertos baja, comandos lentos, muchos documentos examinados por cada devuelto, una colección que se lleva la mayor parte del tiempo y reinicios del servidor.
