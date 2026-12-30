---
title: "Accelerator Detection: Physical, Logical and Partitioned GPUs"
description: "How KUA's base for detecting GPUs and other accelerators treats EC2 instance types, Kubernetes allocatable devices and partitioned GPUs, and what it does not measure."
---

# Accelerator Detection

This page explains the rules KUA uses to say which accelerators a resource has: GPUs, and AWS chips such as Trainium and Inferentia.

::: warning Development version, without a screen
What exists is the base that detects accelerators (#653) and a read-only [inventory in KUA's local API](#accelerated-inventory) (#658). Neither is part of KUA 2.2.3, and no screen uses them yet. The view in the app, EC2 prices, checks in the Advisor and usage metrics (#219) are upcoming work.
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

## Accelerated inventory

`GET /api/cloud/aws/accelerators` lists what the region of a profile has with accelerators. Like the other AWS routes, it needs the KUA session and the `X-Profile-Id` header. `?sources=ec2,eks` reads only some of the sources; without it, KUA reads the four.

| Source | What it is | What it is not |
|---|---|---|
| `ec2` | Instances that exist now, with their state. The summary counts the running ones | Usage of the accelerator |
| `reservations` | Capacity held by [Capacity Reservations](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CapacityReservation.html) and Capacity Blocks | Running instances |
| `eks` | Instance types and sizes that [managed node groups](https://docs.aws.amazon.com/eks/latest/APIReference/API_Nodegroup.html) declare | Running nodes: the desired size is a setting |
| `sagemaker` | Endpoints, notebooks, Studio apps and training jobs that have not finished | EC2 instances of your account |

**There is no grand total.** A node of a node group is also an EC2 instance, and it may use a reservation. When KUA reads EC2 in full in the same request, each node group and reservation says in `ec2Instances` how many of those instances are its own.

**Reservations**

- `type` is `default` or `capacity-block`, as AWS reports it.
- `usedInstances` is the total minus the available ones, only for an active reservation with both counts. Otherwise it is `null`. In a shared reservation, it can include instances of other accounts.
- `expiration.alert` is `expires_soon` when less than 7 days are left, and `ended` when the date has passed and AWS still reports the reservation as current. Canceled and expired reservations are left out.

**Node groups**

- `possible` means that only some of the declared types have an accelerator.
- When only the launch template says the type, the accelerator is `unknown`: KUA does not guess it from the name or the AMI.
- Karpenter and self-managed nodes have no managed node group. They appear in `ec2`, with their cluster when their tags say it. KUA does not read the Kubernetes nodes here yet.

**Incomplete data**

| `status` | Meaning |
|---|---|
| `ok` | The source was read in full. An empty list means there is nothing with accelerators |
| `partial` | A limit was reached or a part failed. There may be more than what is listed |
| `unavailable` | Nothing could be read: `items` is `null`, not an empty list |

Resources whose accelerator is unknown stay in the list, and `summary.complete` is `false` when the total may be higher. If every source fails, the request fails.

**Limits.** Up to 20 pages per list, 50 clusters and 100 node groups. For SageMaker, the details of the first 50 resources of each list and the 100 most recent training jobs.

**Permissions.** Each source needs only its own actions, all of them read only. `actions` lists them in the answer, and a denied call brings the policy to request:

| Source | Actions |
|---|---|
| `ec2` | `ec2:DescribeInstances` |
| `reservations` | `ec2:DescribeCapacityReservations` |
| `eks` | `eks:ListClusters`, `eks:ListNodegroups`, `eks:DescribeNodegroup` |
| `sagemaker` | `ListEndpoints`, `DescribeEndpoint`, `DescribeEndpointConfig`, `ListNotebookInstances`, `DescribeNotebookInstance`, `ListApps`, `DescribeApp`, `ListTrainingJobs` and `DescribeTrainingJob`, with the `sagemaker:` prefix |
| All of them | `ec2:DescribeInstanceTypes`, optional: without it, KUA uses its own table and does not know the memory |

These calls have no charge. The inventory does not include prices or download them, and it does not start, stop, buy or cancel anything.

## Rules for the next changes

- Keep physical, logical and partitioned counts in separate values, and never add one to another.
- Keep unknown apart from zero, and say where each count comes from.
- Do not call a device idle or in use from its allocatable or requested count.
- Bring the documentation in English and Spanish and a [changelog fragment](https://github.com/lnavarrocarter/kuadashboard/blob/main/changes/README.md) in the same pull request.
- Use synthetic data in examples: no customer names, accounts or screenshots.

See also [AWS AI: SageMaker](/features/aws-ai).
