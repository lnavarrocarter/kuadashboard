---
title: "Detección de aceleradores: GPU físicas, lógicas y particionadas"
description: "Cómo trata la base de KUA para detectar GPU y otros aceleradores los tipos de instancia EC2, los dispositivos allocatable de Kubernetes y las GPU particionadas, y qué no mide."
---

# Detección de aceleradores

Esta página explica las reglas que usa KUA para decir qué aceleradores tiene un recurso: GPU, y chips de AWS como Trainium e Inferentia.

::: warning Solo la base
Lo que existe es un módulo base interno (#653), sin pantalla propia. La vista que une EC2, Kubernetes y SageMaker (#658) y las métricas de uso (#219) son trabajo próximo, no funciones disponibles.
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

## Reglas para los próximos cambios

- Guarda las cantidades físicas, lógicas y particionadas en valores separados, y nunca sumes una con otra.
- Distingue desconocido de cero, y di de dónde sale cada cantidad.
- No digas que un dispositivo está libre o en uso a partir de lo allocatable o lo solicitado.
- Incluye en el mismo pull request la documentación en inglés y español y un [fragmento de changelog](https://github.com/lnavarrocarter/kuadashboard/blob/main/changes/README.md).
- Usa datos sintéticos en los ejemplos: sin nombres de clientes, cuentas ni capturas.

Mira también [IA en AWS: SageMaker](/es/features/aws-ai).
