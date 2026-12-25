---
type: added
---

- **SSM tunnel to private databases (#551):** a connection can reach a database in a private VPC through AWS Systems Manager instead of SSH. KUA starts a Session Manager port-forwarding session through an instance with the SSM agent, using an AWS profile it already has, with no SSH key, bastion port or inbound rule. AWS's session-manager-plugin carries the traffic on 127.0.0.1 while the connection is in use, and the session ends after a minute idle. TLS and IAM sign-in still use the database's own name. Errors say what is missing: the plugin, `ssm:StartSession`, or an instance not connected to Systems Manager.

<!-- es -->

- **Túnel SSM a bases privadas (#551):** una conexión puede llegar a una base en una VPC privada a través de AWS Systems Manager en vez de SSH. KUA inicia una sesión de reenvío de puertos de Session Manager a través de una instancia con el agente SSM, con un perfil de AWS que ya tiene, sin clave SSH, sin puerto de bastión y sin reglas de entrada. El session-manager-plugin de AWS lleva el tráfico en 127.0.0.1 mientras se usa la conexión, y la sesión termina tras un minuto sin uso. TLS y el inicio de sesión con IAM siguen usando el nombre propio de la base. Los errores dicen qué falta: el plugin, `ssm:StartSession`, o una instancia no conectada a Systems Manager.
