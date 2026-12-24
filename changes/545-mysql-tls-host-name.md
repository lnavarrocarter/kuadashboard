---
type: security
---

- **MySQL TLS checks the host name again (#545):** with **Verify certificate**, KUA accepted a valid certificate issued to another name, because the MySQL driver checks the name only when asked explicitly. It now refuses that connection, as the setting always described. A server whose certificate does not carry its host name, such as MySQL's auto-generated one, needs **Verify CA only** with its CA.

<!-- es -->

- **TLS de MySQL vuelve a verificar el nombre del host (#545):** con **Verificar certificado**, KUA aceptaba un certificado válido emitido para otro nombre, porque el driver de MySQL solo revisa el nombre si se le pide explícitamente. Ahora rechaza esa conexión, como siempre describió la opción. Un servidor cuyo certificado no lleva su nombre de host, como el que genera MySQL, necesita **Verificar solo la CA** con su CA.
