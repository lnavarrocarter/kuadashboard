---
title: "Accelerator Detection: Physical, Logical and Partitioned GPUs"
description: "How KUA's base for detecting GPUs and other accelerators treats EC2 instance types, Kubernetes allocatable devices and partitioned GPUs, and what it does not measure."
---

# Accelerator Detection

This page explains the rules KUA uses to say which accelerators a resource has: GPUs, and AWS chips such as Trainium and Inferentia.

::: warning Base only
What exists is an internal base module (#653), with no screen of its own. The view that joins EC2, Kubernetes and SageMaker (#658) and the usage metrics (#219) are upcoming work, not available features.
:::

## Where the data comes from

**EC2 instance types.** The main source is [`DescribeInstanceTypes`](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeInstanceTypes.html), where AWS describes the devices of each type. It is a read-only call and needs this permission:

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

The SageMaker tab does not need it: it is not in its [minimum policy](/features/aws-ai#minimum-iam-permissions).

**Fallback.** When that answer is not available, the base falls back to device counts that were checked beforehand for specific instance types. A type without a reliable count stays unknown: unknown is not zero.

**Kubernetes nodes.** A node declares its devices as [extended resources](https://kubernetes.io/docs/tasks/manage-gpus/scheduling-gpus/), such as `nvidia.com/gpu`, published by the device plugin of the vendor.

## Three counts that are not the same

| Count | What it is | Common mistake |
|---|---|---|
| **Physical** | Devices the machine has | Taking it for what Kubernetes offers |
| **Logical** | Units the scheduler can hand out. With [time-slicing](https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/gpu-sharing.html), one GPU is offered as several | Adding them as if they were physical GPUs |
| **Partitioned** | A part of a GPU, such as a [MIG](https://docs.nvidia.com/datacenter/tesla/mig-user-guide/) instance or an instance type with a fraction of a GPU | Rounding it up to a whole GPU |

Synthetic example, three nodes with different setups:

| Node | Physical | What Kubernetes offers | Correct reading |
|---|---|---|---|
| `demo-node-a` | 1 GPU | `nvidia.com/gpu: 1` | One whole GPU |
| `demo-node-b` | 1 GPU, time-slicing by 4 | `nvidia.com/gpu: 4` | Four logical units of one GPU, not four GPUs |
| `demo-node-c` | 1 GPU with MIG | `nvidia.com/mig-1g.5gb: 7` | Seven partitions of one GPU |

The number a node publishes is therefore not enough to know how many physical GPUs it has.

## Allocatable is not usage

- **Capacity** is what the node declares.
- **[Allocatable](https://kubernetes.io/docs/tasks/administer-cluster/reserve-compute-resources/)** is what the node can give to pods in total. It does not go down when pods take devices.
- **Requested** is what pods reserve. A reserved GPU may be doing nothing.
- **Usage** is how busy the device is, and it needs metrics, for example from [DCGM Exporter](https://docs.nvidia.com/datacenter/cloud-native/gpu-telemetry/latest/dcgm-exporter.html). KUA does not read them through this base: that is #219.

In the same way, the **Accelerators per copy** of a SageMaker inference component is what each copy reserves, not what it uses.

## Rules for the next changes

- Keep physical, logical and partitioned counts in separate values, and never add one to another.
- Keep unknown apart from zero, and say where each count comes from.
- Do not call a device idle or in use from its allocatable or requested count.
- Bring the documentation in English and Spanish and a [changelog fragment](https://github.com/lnavarrocarter/kuadashboard/blob/main/changes/README.md) in the same pull request.
- Use synthetic data in examples: no customer names, accounts or screenshots.

See also [AWS AI: SageMaker](/features/aws-ai).
