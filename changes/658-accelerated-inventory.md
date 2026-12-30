---
type: added
---

- **Accelerated inventory, local API only (#658):** KUA's local API can list what a region has with GPU, Trainium or Inferentia: EC2 instances, Capacity Reservations and Capacity Blocks, EKS managed node groups, and SageMaker endpoints, notebooks, Studio apps and training jobs. Each source is a separate view, so nothing is counted twice, and what could not be read is never shown as empty. Reservations that end in less than 7 days are flagged. It is read only, has no charge and has no screen yet.

<!-- es -->

- **Inventario de aceleradores, solo en la API local (#658):** la API local de KUA puede listar lo que tiene una región con GPU, Trainium o Inferentia: instancias EC2, Capacity Reservations y Capacity Blocks, node groups administrados de EKS, y endpoints, notebooks, apps de Studio y trabajos de entrenamiento de SageMaker. Cada fuente es una vista separada, así que nada se cuenta dos veces, y lo que no se pudo leer nunca aparece como vacío. Las reservas que terminan en menos de 7 días quedan señaladas. Es de solo lectura, no tiene costo y todavía no tiene pantalla.
