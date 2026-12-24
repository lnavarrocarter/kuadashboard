---
type: added
---

- **Redis Cluster (#547):** a Redis or Valkey connection can be a cluster. The connect dialog's topology switch has Cluster, which takes one node and optionally more. KUA asks them for the masters and their slots. The overview, health and advisor read every master: the overview sums them and lists each master with its slots, keys and memory, the slow log says which node an entry came from, and memory checks look at the fullest master. Key pages continue from master to master, and each value read and approved change goes to the master that owns the key. A cluster has database 0 only, and cannot use an SSH tunnel or a proxy yet.

<!-- es -->

- **Redis Cluster (#547):** una conexión Redis o Valkey puede ser un cluster. El selector de topología del diálogo de conexión tiene Cluster, que pide un nodo y, si quieres, más. KUA les pregunta por los maestros y sus slots. El resumen, la salud y el advisor leen cada maestro: el resumen los suma y lista cada maestro con sus slots, claves y memoria, el slow log dice de qué nodo vino cada entrada y los chequeos de memoria miran el maestro más lleno. Las páginas de claves siguen de un maestro al siguiente, y cada lectura de valor y cambio aprobado va al maestro dueño de la clave. Un cluster solo tiene la base 0 y todavía no puede usar túnel SSH ni proxy.
