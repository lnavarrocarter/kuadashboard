---
title: "AWS AI: SageMaker Inventory, Permissions and Cost per Hour"
description: "Use KUA to see the SageMaker AI endpoints, notebooks, Studio apps, jobs and models of a region, read only, with a minimum IAM policy and an estimate from the public AWS price list."
---

# AWS AI: SageMaker

The **SageMaker AI** tab, in the **AI** group of AWS, shows what a region has and what is in service now. It is read only.

::: warning Development version
The tab, the price lookup, the Advisor checks and the endpoint metrics are not part of KUA 2.2.3. They are available once their changes are merged and released; the [changelog](/changelog) says in which version. Until then, this page describes the development version.
:::

## Before you start

1. Add an AWS profile: see [Credential setup](/guide/credentials#aws).
2. Give its identity the [read permissions](#minimum-iam-permissions) below.
3. Select the profile and open **AI → SageMaker AI**. KUA reads the region of the profile; to see another region, use a profile of that region.

## What it shows

| Group | Resources | Useful to know |
|---|---|---|
| **Inference** | Endpoints and inference components | **Details** opens the configuration, the variants, their scaling policies and asynchronous inference |
| **Notebooks and Studio** | Notebook instances, Studio apps, spaces and domains | What is in service goes first |
| **Jobs** | Training, processing and batch transform jobs | Only the 100 most recent of each type |
| **Models** | Models and model packages | Listed with their version and approval, without details |

KUA does not return environment variables, hyperparameters or the text of failure reasons: it only says that AWS reports a failure reason.

### Example

Synthetic data: the names, amounts and prices are made up and are not AWS prices.

| Name | Status | Instances | Cost per hour |
|---|---|---|---|
| `demo-chat` | InService | 2 × ml.g5.xlarge | $2.00 |
| `demo-mixed` | InService | 1 × ml.g5.xlarge, Serverless | $1.00 plus an unknown part |
| `demo-new` | Updating | 1 × ml.g5.xlarge | Unknown |

The total of this example is **Known part of the compute cost: $3.00 per hour**, marked as incomplete.

## How to read the states

KUA keeps what it does not know apart from zero.

| You see | It means |
|---|---|
| **None in this region** | The list was read and it is empty |
| **Unknown**, or `?` in a count | AWS did not report the value, or it could not be read |
| **Not read** | The resource is over the limit of details KUA reads |
| **incomplete** in a group | At least one of its lists or details could not be read |
| **The list is cut** | There are more resources in AWS than the ones shown |
| **—** in the cost column | The notebook is stopped or the Studio app is deleted: there is no compute cost to show |

A date of creation or last change is not a start time: AWS does not report since when something has been on.

## Refresh and limits

- KUA reads the details of the first 50 resources of each list, and up to 20 pages of each list. Jobs are limited to one page.
- The automatic refresh reads this tab at most every 5 minutes, or less often if **Help → Options** says so. The refresh button always reads again.
- The `List*` and `Describe*` calls have no charge, but they share the API rate limits of the account.

## Minimum IAM permissions

These are the 22 actions the tab uses, all of them `List*` or `Describe*`. Save the policy as `kua-sagemaker-read.json`:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "KuaSageMakerRead",
      "Effect": "Allow",
      "Action": [
        "sagemaker:DescribeApp",
        "sagemaker:DescribeDomain",
        "sagemaker:DescribeEndpoint",
        "sagemaker:DescribeEndpointConfig",
        "sagemaker:DescribeInferenceComponent",
        "sagemaker:DescribeNotebookInstance",
        "sagemaker:DescribeProcessingJob",
        "sagemaker:DescribeTrainingJob",
        "sagemaker:DescribeTransformJob",
        "sagemaker:ListApps",
        "sagemaker:ListDomains",
        "sagemaker:ListEndpoints",
        "sagemaker:ListInferenceComponents",
        "sagemaker:ListModelPackages",
        "sagemaker:ListModels",
        "sagemaker:ListNotebookInstances",
        "sagemaker:ListProcessingJobs",
        "sagemaker:ListSpaces",
        "sagemaker:ListTrainingJobs",
        "sagemaker:ListTransformJobs"
      ],
      "Resource": "*"
    },
    {
      "Sid": "KuaSageMakerScalingRead",
      "Effect": "Allow",
      "Action": [
        "application-autoscaling:DescribeScalableTargets",
        "application-autoscaling:DescribeScalingPolicies"
      ],
      "Resource": "*"
    }
  ]
}
```

An administrator can create it and attach it to the role of the profile. `111122223333` and `KuaReadOnly` are examples:

```bash
aws iam create-policy \
  --policy-name KuaSageMakerRead \
  --policy-document file://kua-sagemaker-read.json

aws iam attach-role-policy \
  --role-name KuaReadOnly \
  --policy-arn arn:aws:iam::111122223333:policy/KuaSageMakerRead
```

The policy uses `"Resource": "*"` because it covers whole lists. To limit the `Describe*` actions to some resources, see the [SageMaker actions and resources](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonsagemaker.html) and the [Application Auto Scaling ones](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsapplicationautoscaling.html).

When at least one list loads, a missing permission hides only the sections it affects. If every list fails, the whole tab shows an error instead. **Request access** prepares the message and the policy to send to your administrator; KUA does not change IAM.

## Cost per hour

**Look up public prices** estimates the compute cost per hour of the endpoints, notebooks and Studio apps in service.

- It runs only when you click it, never with the automatic refresh.
- KUA downloads the [public AWS price list](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/using-the-aws-price-list-bulk-api-fetching-price-list-files-manually.html) of the region from `pricing.us-east-1.amazonaws.com`. It sends only the region, uses no credentials and has no charge. It is not Cost Explorer.
- KUA keeps the prices of a region for 24 hours, and shows the date AWS published them. Changing the profile clears them from the tab.

### What it leaves out

- **Not included:** jobs, storage, traffic, other charges and your discounts. It is not your bill.
- **Serverless variants** say **Unknown**: they have no price per hour in service.
- **Resources that are not in service**, such as an endpoint being updated, say **Unknown**, except stopped notebooks and deleted apps.
- **Inference components** have no cost of their own: they run on the instances of their endpoint.
- **Kernel apps of Studio Classic:** up to four of the same user and instance type [can share an instance](https://docs.aws.amazon.com/whitepapers/latest/sagemaker-studio-admin-best-practices/multiple-domains-and-shared-spaces.html), which is [billed once](https://docs.aws.amazon.com/sagemaker/latest/dg/notebooks-usage-metering.html). KUA cannot tell which ones share it, so it prices one and the others say **Unknown**.
- KUA never uses the price of another region, another use or EC2 to fill a gap.

### Signs of cost to review

These are signs to look into, not proof that something is idle:

- Endpoints in service that you do not recognize, or with more instances than you expected.
- Endpoints whose auto scaling says **Not set**: their number of instances does not follow demand through Application Auto Scaling.
- Notebooks and Studio apps in service. In apps, compare with **Last user activity**; a process may still be running after it.
- Shadow variants: they have instances of their own, and the estimate adds them.

For what AWS actually billed, use the costs of the [AWS Overview](./aws.md).

## Advisor checks

The AWS Advisor reviews the SageMaker resources of the region: notebook and domain security, Studio apps without recent activity, endpoints with one instance and no auto scaling, and repeated training failures. It only reads, with calls that have no charge, and changes nothing. AI agents get the same findings from the `aws_advisor` MCP tool.

The Advisor does not check whether an endpoint receives invocations: that needs CloudWatch metrics, which are billed, and KUA does not read them there without a budget you accept. See [SageMaker AI checks](./advisor.md#sagemaker-ai-checks).

## Endpoint metrics in an application

You can add an endpoint to an application in KUApps and collect the invocations, errors, latency and CPU, memory and GPU utilization of each production variant.

- **You accept the cost first.** CloudWatch charges for each metric requested. **Details** shows the estimate, and KUA adds the metrics only after you accept it for that application, endpoint and variants. Adding the endpoint reads no metrics.
- **Unknown is not healthy.** If KUA does not know the variants, it requests no metrics. If a variant has no traffic or a metric is missing, the endpoint's health is unknown, unless another variant exceeds a threshold.
- **It needs one more permission:** `cloudwatch:GetMetricData`, which is not in the policy above.

See [SageMaker endpoints](./observability.md#sagemaker-endpoints) for the steps, the cost and the limits.

## Troubleshooting

| Problem | What to do |
|---|---|
| A section says these credentials have no permission | Use **Request access**, or add the action from the policy above. Service control policies and permission boundaries can also deny it |
| The whole tab fails with expired credentials | Sign in again, for example with `aws sso login --profile PROFILE`, and refresh |
| Everything is empty | Check that the profile is of the region where the resources are |
| Many resources say **Not read** | They are over the limit of 50 details per list. Check them in the AWS console |
| AWS answers `ThrottlingException` or `Rate exceeded` | Wait before you refresh: other tools share the limit of the account |
| The price button is disabled | The profile has no region. Set one and refresh |
| No public price list was found | AWS does not publish that file for the region, or a network filter blocks it |
| KUA is already downloading the prices of other regions | It downloads two regions at a time. Try again in a few seconds |
| The price list took too long or could not be downloaded | Allow HTTPS to `pricing.us-east-1.amazonaws.com`. KUA does not follow redirects, so a proxy sign-in page also fails |

To check a permission outside KUA with the same profile:

```bash
aws sagemaker list-endpoints --max-results 1 --region us-east-1 --profile PROFILE
```

## Not available yet

- **Starting, stopping or deleting** SageMaker resources from KUA (#655, #656 and #657). The tab has no buttons for it; use the AWS console or CLI.
- **Accelerators in one view** for EC2, Kubernetes and SageMaker (#658), and their **usage metrics** (#219). See [how accelerators are detected](/architecture/accelerators).
- **Endpoints without invocations in the Advisor** (#216), and the **full inventory in the MCP tools**: an AI agent reads the Advisor findings, not this list of resources.
- **Logs** of endpoints and training jobs in applications and log intelligence (#217).
- **Endpoints in the resource picker of KUApps** (#217). For now, add them from this tab.
- **Metrics of shadow variants** (#217). Only production variants are collected.

## AI agents and Kiro

KUA can add its MCP server to Kiro's configuration. That covers the installation and the MCP server; KUA has not been validated inside the real Kiro IDE. To install it, see [AI Agents](./ai-agents.md#cursor-windsurf-gemini-cli-and-kiro) and [Kiro](./vscode.md#kiro).
