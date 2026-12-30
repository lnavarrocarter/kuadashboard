---
title: "Detección de aceleradores: GPU físicas, lógicas y particionadas"
description: "Cómo trata la base de KUA para detectar GPU y otros aceleradores los tipos de instancia EC2, los dispositivos allocatable de Kubernetes y las GPU particionadas, y qué no mide."
---

# Detección de aceleradores

Esta página explica las reglas que usa KUA para decir qué aceleradores tiene un recurso: GPU, y chips de AWS como Trainium e Inferentia.

::: warning Versión de desarrollo, sin pantalla
Lo que existe es la base que detecta aceleradores (#653) y un [inventario de solo lectura en la API local de KUA](#inventario-de-aceleradores) (#658). Ninguno es parte de KUA 2.2.3, y ninguna pantalla los usa todavía. La vista en la app, los precios de EC2, los chequeos en el Advisor y las métricas de uso (#219) son trabajo próximo.
:::

## De dónde salen los datos

**Tipos de instancia EC2.** La fuente principal es [`DescribeInstanceTypes`](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeInstanceTypes.html), donde AWS describe los dispositivos de cada tipo. Es una llamada de solo lectura y necesita este permiso:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "KuaInstanceTypesRead",
      "Effect": "Allow",
      "Action": "ec2:DescribeInstanceTypes",
      "Resource": "*"
    }
  ]
}
```

La pestaña de SageMaker no lo necesita: no está en su [política mínima](/es/features/aws-ai#permisos-iam-minimos).

**Alternativa.** Cuando esa respuesta no está disponible, la base recurre a cantidades de dispositivos comprobadas de antemano para tipos de instancia concretos. Un tipo sin una cantidad confiable queda como desconocido: desconocido no es cero.

**Nodos de Kubernetes.** Un nodo declara sus dispositivos como [recursos extendidos](https://kubernetes.io/docs/tasks/manage-gpus/scheduling-gpus/), como `nvidia.com/gpu`, que publica el device plugin del fabricante.

## Tres cantidades que no son lo mismo

| Cantidad | Qué es | Error común |
|---|---|---|
| **Física** | Los dispositivos que tiene la máquina | Tomarla por lo que ofrece Kubernetes |
| **Lógica** | Las unidades que puede repartir el scheduler. Con [time-slicing](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html), una GPU se ofrece como varias | Sumarlas como si fueran GPU físicas |
| **Particionada** | Una parte de una GPU, como una instancia [MIG](https://docs.nvidia.com/datacenter/tesla/mig-user-guide/) o un tipo de instancia con una fracción de GPU | Redondearla a una GPU completa |

Ejemplo sintético, tres nodos con configuraciones distintas:

| Nodo | Física | Lo que ofrece Kubernetes | Lectura correcta |
|---|---|---|---|
| `demo-node-a` | 1 GPU | `nvidia.com/gpu: 1` | Una GPU completa |
| `demo-node-b` | 1 GPU, time-slicing de 4 | `nvidia.com/gpu: 4` | Cuatro unidades lógicas de una GPU, no cuatro GPU |
| `demo-node-c` | 1 GPU con MIG | `nvidia.com/mig-1g.5gb: 7` | Siete particiones de una GPU |

Por eso, el número que publica un nodo no basta para saber cuántas GPU físicas tiene.

## Allocatable no es utilización

- **Capacity** es lo que declara el nodo.
- **[Allocatable](https://kubernetes.io/docs/tasks/administer-cluster/reserve-compute-resources/)** es lo que el nodo puede dar a los pods en total. No baja cuando los pods toman dispositivos.
- **Solicitado** es lo que reservan los pods. Una GPU reservada puede no estar haciendo nada.
- **Utilización** es cuán ocupado está el dispositivo, y necesita métricas, por ejemplo de [DCGM Exporter](https://docs.nvidia.com/datacenter/cloud-native/gpu-telemetry/latest/dcgm-exporter.html). KUA no las lee con esta base: eso es #219.

Del mismo modo, los aceleradores por copia de un componente de inferencia de SageMaker son lo que reserva cada copia, no lo que usa.

## Inventario de aceleradores

`GET /api/cloud/aws/accelerators` lista lo que tiene con aceleradores la región de un perfil. Como las demás rutas de AWS, necesita la sesión de KUA y el encabezado `X-Profile-Id`. `?sources=ec2,eks` lee solo algunas fuentes; sin él, KUA lee las cuatro.

| Fuente | Qué es | Qué no es |
|---|---|---|
| `ec2` | Instancias que existen ahora, con su estado. El resumen cuenta las que están en ejecución | Utilización del acelerador |
| `reservations` | Capacidad retenida por [Capacity Reservations](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CapacityReservation.html) y Capacity Blocks | Instancias en ejecución |
| `eks` | Tipos de instancia y tamaños que declaran los [node groups administrados](https://docs.aws.amazon.com/eks/latest/APIReference/API_Nodegroup.html) | Nodos en ejecución: el tamaño deseado es una configuración |
| `sagemaker` | Endpoints, notebooks, apps de Studio y trabajos de entrenamiento sin terminar | Instancias EC2 de tu cuenta |

**No hay un total general.** Un nodo de un node group también es una instancia EC2, y puede usar una reserva. Cuando KUA lee EC2 completo en la misma solicitud, cada node group y cada reserva dice en `ec2Instances` cuántas de esas instancias son suyas.

**Reservas**

- `type` es `default` o `capacity-block`, como lo informa AWS.
- `usedInstances` es el total menos las disponibles, solo en una reserva activa que tenga ambas cantidades. Si no, es `null`. En una reserva compartida, puede incluir instancias de otras cuentas.
- `expiration.alert` es `expires_soon` cuando quedan menos de 7 días, y `ended` cuando la fecha ya pasó y AWS todavía informa la reserva como vigente. Las reservas canceladas y vencidas quedan fuera.

**Node groups**

- `possible` significa que solo algunos de los tipos declarados tienen acelerador.
- Cuando solo la launch template dice el tipo, el acelerador es `unknown`: KUA no lo adivina por el nombre ni por la AMI.
- Los nodos de Karpenter y los autogestionados no tienen un node group administrado. Aparecen en `ec2`, con su clúster cuando sus tags lo dicen. KUA todavía no lee aquí los nodos de Kubernetes.

**Datos incompletos**

| `status` | Significado |
|---|---|
| `ok` | La fuente se leyó completa. Una lista vacía significa que no hay nada con aceleradores |
| `partial` | Se alcanzó un límite o falló una parte. Puede haber más de lo que aparece |
| `unavailable` | No se pudo leer nada: `items` es `null`, no una lista vacía |

Los recursos cuyo acelerador se desconoce siguen en la lista, y `summary.complete` es `false` cuando el total puede ser mayor. Si fallan todas las fuentes, falla la solicitud.

**Límites.** Hasta 20 páginas por lista, 50 clústeres y 100 node groups. En SageMaker, los detalles de los primeros 50 recursos de cada lista y los 100 trabajos de entrenamiento más recientes.

**Permisos.** Cada fuente necesita solo sus acciones, todas de solo lectura. La respuesta las lista en `actions`, y una llamada denegada trae la política que debes solicitar:

| Fuente | Acciones |
|---|---|
| `ec2` | `ec2:DescribeInstances` |
| `reservations` | `ec2:DescribeCapacityReservations` |
| `eks` | `eks:ListClusters`, `eks:ListNodegroups`, `eks:DescribeNodegroup` |
| `sagemaker` | `ListEndpoints`, `DescribeEndpoint`, `DescribeEndpointConfig`, `ListNotebookInstances`, `DescribeNotebookInstance`, `ListApps`, `DescribeApp`, `ListTrainingJobs` y `DescribeTrainingJob`, con el prefijo `sagemaker:` |
| Todas | `ec2:DescribeInstanceTypes`, opcional: sin él, KUA usa su propia tabla y no conoce la memoria |

Estas llamadas no tienen costo. El inventario no incluye precios ni los descarga, y no inicia, detiene, compra ni cancela nada.

## Reglas para los próximos cambios

- Guarda las cantidades físicas, lógicas y particionadas en valores separados, y nunca sumes una con otra.
- Distingue desconocido de cero, y di de dónde sale cada cantidad.
- No digas que un dispositivo está libre o en uso a partir de lo allocatable o lo solicitado.
- Incluye en el mismo pull request la documentación en inglés y español y un [fragmento de changelog](https://github.com/lnavarrocarter/kuadashboard/blob/main/changes/README.md).
- Usa datos sintéticos en los ejemplos: sin nombres de clientes, cuentas ni capturas.

Mira también [IA en AWS: SageMaker](/es/features/aws-ai).
