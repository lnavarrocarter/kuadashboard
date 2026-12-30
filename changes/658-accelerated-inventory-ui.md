---
type: added
---

- **AWS Accelerators tab (#658):** AWS → Compute → Accelerators shows what a region has with GPU, Trainium or Inferentia: EC2 instances, Capacity Reservations and Capacity Blocks, EKS managed node groups and SageMaker. You choose the sources and KUA reads them only when you ask. Each source has its own count, so nothing is added twice, and what could not be read is never shown as zero. You can filter by accelerator and state, see which reservations end in less than 7 days, and open a resource in its tab. It does not show usage or prices.

<!-- es -->

- **Pestaña Aceleradores de AWS (#658):** AWS → Cómputo → Aceleradores muestra lo que tiene una región con GPU, Trainium o Inferentia: instancias EC2, Capacity Reservations y Capacity Blocks, node groups administrados de EKS y SageMaker. Eliges las fuentes y KUA las lee solo cuando lo pides. Cada fuente tiene su propio conteo, así que nada se suma dos veces, y lo que no se pudo leer nunca aparece como cero. Puedes filtrar por acelerador y estado, ver qué reservas terminan en menos de 7 días y abrir un recurso en su pestaña. No muestra utilización ni precios.
