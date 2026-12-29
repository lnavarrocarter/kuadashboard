---
type: added
---

- **Approve all requests at once (#632):** **Databases → Requests** in the desktop app has **Approve all (N)…** when several requests wait on the connection. One native confirmation shows up to 20 of them (the most a connection keeps pending), each statement whole and numbered in the order KUA applies them, oldest first, with its environment, risk, rows and warnings. KUA applies them one at a time, each with the hash of the statement shown and the same checks as a single approval, and stops at the first one that does not apply; the ones after it stay pending. Undos are still approved from their own card, and statements too long to show together are approved one by one. The browser still cannot approve.

<!-- es -->

- **Aprobar todas las solicitudes de una vez (#632):** **Databases → Solicitudes** en la app de escritorio tiene **Aprobar todas (N)…** cuando hay varias solicitudes esperando en la conexión. Una sola confirmación nativa muestra hasta 20 (el máximo que una conexión deja pendientes), cada sentencia completa y numerada en el orden en que KUA las aplica, de la más antigua a la más nueva, con su entorno, riesgo, filas y avisos. KUA las aplica una por una, cada una con el hash de la sentencia mostrada y las mismas revisiones que una aprobación individual, y se detiene en la primera que no se aplica; las siguientes quedan pendientes. Las de deshacer se siguen aprobando desde su propia tarjeta, y las sentencias demasiado largas para mostrarlas juntas se aprueban una por una. El navegador sigue sin poder aprobar.
