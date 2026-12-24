---
type: added
---

- **Redis behind Sentinel (#547):** a Redis or Valkey connection can name sentinels instead of one server. The connect dialog has a topology switch and takes the first sentinel's host and port, more sentinels, the master's name and the sentinels' own user and password. KUA asks the sentinels where the master is and connects to it, so every section, value read and approved change works the same. The Redis view shows the master's name, and a wrong name gets its own error. Sentinel connections cannot use an SSH tunnel or a proxy yet.

<!-- es -->

- **Redis detrás de Sentinel (#547):** una conexión Redis o Valkey puede nombrar sentinels en vez de un servidor. El diálogo de conexión tiene un selector de topología y pide el host y puerto del primer sentinel, más sentinels, el nombre del maestro y el usuario y contraseña propios de los sentinels. KUA pregunta a los sentinels dónde está el maestro y se conecta a él, así que cada sección, lectura de valores y cambio aprobado funciona igual. La vista Redis muestra el nombre del maestro, y un nombre equivocado tiene su propio error. Las conexiones Sentinel todavía no pueden usar túnel SSH ni proxy.
