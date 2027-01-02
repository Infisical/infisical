import { INFRA_RUN_STATUS_DISPLAY, InfraTone } from "./display";
import {
  InfraChangeAction,
  InfraCredentialProvider,
  InfraEngine,
  InfraRunKind,
  InfraRunStatus,
  InfraRunTrigger,
  InfraStateBackendType,
  InfraTriggerMode,
  InfraVariableCategory,
  InfraVcsProvider,
  TInfraResource,
  TInfraResourceChange,
  TInfraRun,
  TInfraSettings,
  TInfraProject
} from "./types";

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

export const INFRA_ENGINE_DISPLAY: Record<
  InfraEngine,
  { label: string; binary: string; description: string; versions: string[] }
> = {
  [InfraEngine.OpenTofu]: {
    label: "OpenTofu",
    binary: "tofu",
    description: "The open source Terraform fork maintained by the Linux Foundation.",
    versions: ["1.10.6", "1.9.3", "1.8.8", "1.7.7", "1.6.3"]
  },
  [InfraEngine.Terraform]: {
    label: "Terraform (open source)",
    binary: "terraform",
    description: "HashiCorp Terraform releases published under the MPL 2.0 license.",
    versions: ["1.5.7", "1.4.7", "1.3.10"]
  },
  [InfraEngine.Custom]: {
    label: "Custom",
    binary: "",
    description: "Your own container image and command, such as Terragrunt or a pinned build.",
    versions: []
  }
};

export const INFRA_ENGINES_COMING_SOON: InfraEngine[] = [InfraEngine.Custom];

export const demoInfraRunLinks = (
  repository: string | undefined,
  run: Pick<TInfraRun, "branch" | "commitSha" | "pullRequestNumber">
): TInfraRun["links"] => {
  if (!repository) return undefined;
  const base = `https://github.com/${repository}`;
  return {
    commit: `${base}/commit/${run.commitSha}`,
    branch: `${base}/tree/${run.branch}`,
    pullRequest: run.pullRequestNumber ? `${base}/pull/${run.pullRequestNumber}` : undefined
  };
};

export const getInfraEngineLabel = (
  settings: Pick<TInfraSettings, "engine" | "engineVersion" | "customImage">
) =>
  settings.engine === InfraEngine.Custom
    ? settings.customImage || "Custom engine"
    : `${INFRA_ENGINE_DISPLAY[settings.engine].label} ${settings.engineVersion}`;

const resource = (
  address: string,
  attributes: Record<string, string>,
  updatedMinutesAgo: number
): TInfraResource => {
  const parts = address.split(".");
  const module = parts[0] === "module" ? `module.${parts[1]}` : "root";
  const [type, name] = parts.slice(-2);
  return {
    address,
    type,
    name,
    provider: `registry.terraform.io/hashicorp/${type.split("_")[0]}`,
    module,
    updatedAt: minutesAgo(updatedMinutesAgo),
    attributes
  };
};

const seedResources = (): TInfraResource[] => [
  resource(
    "module.network.aws_vpc.main",
    { id: "vpc-0a1b2c3d4e5f67890", cidr_block: "10.0.0.0/16", enable_dns_hostnames: "true" },
    60 * 24 * 21
  ),
  resource(
    "module.network.aws_subnet.private_a",
    { id: "subnet-04d7a9c1e2b3f5a61", cidr_block: "10.0.1.0/24", availability_zone: "us-east-1a" },
    60 * 24 * 21
  ),
  resource(
    "module.network.aws_subnet.private_b",
    { id: "subnet-09b8e7d6c5a4f3210", cidr_block: "10.0.2.0/24", availability_zone: "us-east-1b" },
    60 * 24 * 21
  ),
  resource(
    "module.network.aws_security_group.api",
    { id: "sg-0f1e2d3c4b5a69788", name: "api-sg", ingress: "443/tcp from 10.0.0.0/16" },
    60 * 26
  ),
  resource(
    "aws_db_instance.primary",
    {
      id: "acme-prod-primary",
      engine: "postgres",
      engine_version: "16.4",
      instance_class: "db.r6g.large",
      allocated_storage: "200",
      multi_az: "true"
    },
    60 * 26
  ),
  resource(
    "aws_ecs_cluster.api",
    { id: "arn:aws:ecs:us-east-1:481516234200:cluster/api", name: "api" },
    60 * 24 * 14
  ),
  resource(
    "aws_ecs_service.api",
    { id: "api", desired_count: "4", launch_type: "FARGATE", task_definition: "api:87" },
    95
  ),
  resource(
    "aws_lb.public",
    {
      id: "app/public/50dc6c495c0c9188",
      dns_name: "public-1234567890.us-east-1.elb.amazonaws.com"
    },
    60 * 24 * 14
  ),
  resource(
    "aws_s3_bucket.assets",
    { id: "acme-prod-assets", versioning: "Enabled", acl: "private" },
    60 * 24 * 9
  ),
  resource(
    "aws_iam_role.task_execution",
    { id: "api-task-execution", arn: "arn:aws:iam::481516234200:role/api-task-execution" },
    60 * 24 * 14
  ),
  resource(
    "aws_cloudwatch_log_group.api",
    { id: "/ecs/api", retention_in_days: "30" },
    60 * 24 * 14
  ),
  resource(
    "aws_route53_record.api",
    { id: "Z0123456789ABC_api.acme.dev_A", name: "api.acme.dev", type: "A" },
    60 * 24 * 14
  )
];

const change = (
  address: string,
  action: InfraChangeAction,
  attributes: TInfraResourceChange["attributes"]
): TInfraResourceChange => {
  const type = address.split(".").slice(-2)[0];
  return {
    address,
    type,
    provider: `registry.terraform.io/hashicorp/${type.split("_")[0]}`,
    action,
    attributes
  };
};

export const SAMPLE_CHANGE_SETS: TInfraResourceChange[][] = [
  [
    change("aws_ecs_service.api", InfraChangeAction.Update, [
      { key: "desired_count", before: "4", after: "6" },
      { key: "task_definition", before: "api:87", after: "api:88" }
    ]),
    change("aws_cloudwatch_log_group.api", InfraChangeAction.Update, [
      { key: "retention_in_days", before: "30", after: "90" }
    ])
  ],
  [
    change("aws_elasticache_cluster.sessions", InfraChangeAction.Create, [
      { key: "cluster_id", before: null, after: "sessions" },
      { key: "engine", before: null, after: "redis" },
      { key: "node_type", before: null, after: "cache.t4g.small" },
      { key: "num_cache_nodes", before: null, after: "1" },
      { key: "auth_token", before: null, after: "(sensitive value)", sensitive: true }
    ]),
    change("module.network.aws_security_group.api", InfraChangeAction.Update, [
      {
        key: "ingress",
        before: "443/tcp from 10.0.0.0/16",
        after: "443/tcp from 10.0.0.0/16, 6379/tcp from 10.0.0.0/16"
      }
    ])
  ],
  [
    {
      ...change("aws_db_instance.primary", InfraChangeAction.Replace, [
        { key: "instance_class", before: "db.r6g.large", after: "db.r6g.xlarge" },
        { key: "storage_encrypted", before: "false", after: "true", forcesReplacement: true },
        {
          key: "password",
          before: "(sensitive value)",
          after: "(sensitive value)",
          sensitive: true
        }
      ]),
      reason: "storage_encrypted cannot be updated in place"
    },
    {
      ...change("aws_s3_bucket.legacy_uploads", InfraChangeAction.Delete, [
        { key: "bucket", before: "acme-legacy-uploads", after: null },
        { key: "acl", before: "private", after: null }
      ]),
      reason: "Removed from the configuration"
    }
  ]
];

export const countChanges = (changes: TInfraResourceChange[]) => ({
  add: changes.filter(
    (c) => c.action === InfraChangeAction.Create || c.action === InfraChangeAction.Replace
  ).length,
  change: changes.filter((c) => c.action === InfraChangeAction.Update).length,
  destroy: changes.filter(
    (c) => c.action === InfraChangeAction.Delete || c.action === InfraChangeAction.Replace
  ).length
});

export const countRunChanges = (run: Pick<TInfraRun, "resourceChanges" | "changeCounts">) =>
  run.changeCounts ?? countChanges(run.resourceChanges);

export const isInfraRunWithoutChanges = (
  run: Pick<TInfraRun, "status" | "resourceChanges" | "changeCounts">
) => {
  const counts = countRunChanges(run);
  return (
    run.status === InfraRunStatus.PlannedAndFinished &&
    run.resourceChanges.length === 0 &&
    counts.add + counts.change + counts.destroy === 0
  );
};

export const getInfraRunStatusDisplay = (
  run: Pick<TInfraRun, "status" | "isWaitingToApply" | "resourceChanges" | "changeCounts">
): { label: string; tone: InfraTone } => {
  if (isInfraRunWithoutChanges(run)) return { label: "No Changes", tone: "success" };
  if (run.status === InfraRunStatus.Applying && run.isWaitingToApply)
    return { label: "Waiting to Apply", tone: "neutral" };
  return INFRA_RUN_STATUS_DISPLAY[run.status];
};

const ACTION_VERB: Record<InfraChangeAction, string> = {
  [InfraChangeAction.Create]: "will be created",
  [InfraChangeAction.Update]: "will be updated in-place",
  [InfraChangeAction.Delete]: "will be destroyed",
  [InfraChangeAction.Replace]: "must be replaced"
};

export const buildPlanLog = (
  changes: TInfraResourceChange[],
  settings: Pick<TInfraSettings, "engine" | "engineVersion" | "customImage" | "executor">,
  isDestroy = false
) => {
  const engineName =
    settings.engine === InfraEngine.Terraform ? "Terraform" : getInfraEngineLabel(settings);
  const tool = settings.engine === InfraEngine.Terraform ? "Terraform" : "OpenTofu";
  const { add, change: changed, destroy } = countChanges(changes);
  return [
    `Running on gateway ${settings.executor?.name ?? "unassigned"}`,
    settings.engine === InfraEngine.Custom
      ? `Pulling ${engineName}`
      : `${engineName.replace(/ \S+$/, "")} v${settings.engineVersion}`,
    "on linux_amd64",
    "Initializing plugins and modules...",
    "Fetching short-lived provider credentials from Infisical...",
    "module.network.aws_vpc.main: Refreshing state... [id=vpc-0a1b2c3d4e5f67890]",
    "aws_ecs_cluster.api: Refreshing state... [id=arn:aws:ecs:us-east-1:481516234200:cluster/api]",
    "aws_db_instance.primary: Refreshing state... [id=acme-prod-primary]",
    "",
    isDestroy
      ? `${tool} will destroy all managed infrastructure.`
      : `${tool} will perform the following actions:`,
    "",
    ...changes.map((c) => `  # ${c.address} ${ACTION_VERB[c.action]}`),
    "",
    changes.length
      ? `Plan: ${add} to add, ${changed} to change, ${destroy} to destroy.`
      : "No changes. Your infrastructure matches the configuration."
  ].join("\n");
};

const ESC = String.fromCharCode(27);
const bold = (text: string) => `${ESC}[0m${ESC}[1m${text}${ESC}[0m`;
const red = (text: string) => `${ESC}[31m${text}${ESC}[0m`;

export const buildApplyLog = (changes: TInfraResourceChange[]) => {
  const { add, change: changed, destroy } = countChanges(changes);
  return [
    ...changes.flatMap((c) => {
      const destroyed = ["Destroying...", "Destruction complete after 4s"];
      const created = ["Creating...", "Creation complete after 12s"];
      const steps = {
        [InfraChangeAction.Create]: created,
        [InfraChangeAction.Delete]: destroyed,
        [InfraChangeAction.Replace]: [...destroyed, ...created],
        [InfraChangeAction.Update]: ["Modifying...", "Modifications complete after 8s"]
      }[c.action];
      return steps.map((step) => bold(`${c.address}: ${step}`));
    }),
    "",
    `${ESC}[1m${ESC}[32mApply complete! Resources: ${add} added, ${changed} changed, ${destroy} destroyed.${ESC}[0m`
  ].join("\n");
};

// The last change fails the way the engine reports it; the ones before it finish.
const buildFailedApplyLog = (changes: TInfraResourceChange[], errorMessage: string) => {
  const failed = changes[changes.length - 1];
  const [title, ...detail] = errorMessage.replace(/^Error: /, "").split(": ");
  return [
    buildApplyLog(changes.slice(0, -1)).split("\n").slice(0, -2).join("\n"),
    bold(
      `${failed.address}: ${failed.action === InfraChangeAction.Create ? "Creating" : "Destroying"}...`
    ),
    red("╷"),
    `${red("│")} ${ESC}[1m${ESC}[31mError: ${ESC}[0m${bold(title)}`,
    `${red("│")} `,
    `${red("│")}   with ${failed.address},`,
    `${red("│")} `,
    `${red("│")} ${detail.join(": ")}`,
    red("╵")
  ].join("\n");
};

type SeedRun = Pick<TInfraRun, "message" | "status" | "kind" | "trigger" | "createdBy"> & {
  minutes: number;
  changeSet: number | null;
  pullRequestNumber?: number;
  branch?: string;
  errorMessage?: string;
};

const SEED_RUNS: SeedRun[] = [
  {
    message: "Scale API service to 6 tasks",
    status: InfraRunStatus.NeedsConfirmation,
    kind: InfraRunKind.PlanAndApply,
    trigger: InfraRunTrigger.VcsPush,
    createdBy: "maria@acme.dev",
    minutes: 8,
    changeSet: 0
  },
  {
    message: "Add Redis session cache",
    status: InfraRunStatus.PlannedAndFinished,
    kind: InfraRunKind.Speculative,
    trigger: InfraRunTrigger.PullRequest,
    createdBy: "devon@acme.dev",
    minutes: 42,
    changeSet: 1,
    pullRequestNumber: 214,
    branch: "feat/session-cache"
  },
  {
    message: "Bump task definition to api:87",
    status: InfraRunStatus.Applied,
    kind: InfraRunKind.PlanAndApply,
    trigger: InfraRunTrigger.VcsPush,
    createdBy: "maria@acme.dev",
    minutes: 95,
    changeSet: 0
  },
  {
    message: "Resize primary database and drop legacy bucket",
    status: InfraRunStatus.Errored,
    kind: InfraRunKind.PlanAndApply,
    trigger: InfraRunTrigger.Manual,
    createdBy: "sam@acme.dev",
    minutes: 60 * 5,
    changeSet: 2,
    errorMessage:
      "Error: deleting S3 Bucket (acme-legacy-uploads): BucketNotEmpty: The bucket you tried to delete is not empty"
  },
  {
    message: "Tighten API security group ingress",
    status: InfraRunStatus.Applied,
    kind: InfraRunKind.PlanAndApply,
    trigger: InfraRunTrigger.VcsPush,
    createdBy: "devon@acme.dev",
    minutes: 60 * 26,
    changeSet: 1
  },
  {
    message: "Rename log group (experiment)",
    status: InfraRunStatus.Discarded,
    kind: InfraRunKind.PlanAndApply,
    trigger: InfraRunTrigger.Api,
    createdBy: "ci-deployer",
    minutes: 60 * 49,
    changeSet: 0
  },
  {
    message: "Nightly drift check",
    status: InfraRunStatus.PlannedAndFinished,
    kind: InfraRunKind.Speculative,
    trigger: InfraRunTrigger.Api,
    createdBy: "ci-deployer",
    minutes: 60 * 54,
    changeSet: null
  },
  {
    message: "Enable versioning on assets bucket",
    status: InfraRunStatus.Applied,
    kind: InfraRunKind.PlanAndApply,
    trigger: InfraRunTrigger.VcsPush,
    createdBy: "sam@acme.dev",
    minutes: 60 * 24 * 9,
    changeSet: 0
  }
];

const sha = (seed: number) =>
  Array.from({ length: 7 }, (_, i) => ((seed * 31 + i * 17) % 16).toString(16)).join("");

// What one stack holds. The demo store adds the project's stack list and variables around it.
export type TInfraStackSeed = Omit<
  TInfraProject,
  "stackId" | "stack" | "stacks" | "inheritedVariables"
>;

export const seedInfraProject = (projectId: string, isBlank = false): TInfraStackSeed => {
  const settings: TInfraProject["settings"] = {
    engine: InfraEngine.OpenTofu,
    engineVersion: INFRA_ENGINE_DISPLAY[InfraEngine.OpenTofu].versions[0],
    customImage: "",
    customCommand: "",
    executor: isBlank
      ? null
      : { gatewayId: "demo-gateway", gatewayPoolId: null, name: "prod-us-east-1-gateway" },
    workingDirectory: isBlank ? "" : "infra/environments/prod",
    branch: "",
    triggerMode: isBlank ? InfraTriggerMode.Always : InfraTriggerMode.Paths,
    triggerPaths: isBlank ? [] : ["infra/environments/prod", "infra/modules"],
    autoApply: false,
    autoApplyRunTriggers: false,
    vcs: isBlank
      ? null
      : {
          provider: InfraVcsProvider.GitHub,
          connectionId: "demo-github-connection",
          connectionName: "acme-github",
          repository: "acme/infrastructure",
          branch: "main",
          speculativePlansEnabled: true,
          postPlanComments: true
        },
    stateBackend: {
      type: InfraStateBackendType.Managed,
      connectionId: "",
      connectionName: "",
      bucket: "",
      region: "us-east-1",
      keyPrefix: "",
      retainVersions: 50
    },
    lock: null
  };

  if (isBlank) {
    return {
      projectId,
      runs: [],
      stateVersions: [],
      resources: [],
      outputs: [],
      variables: [],
      credentials: [],
      settings
    };
  }

  const engineLabel = getInfraEngineLabel(settings);
  const runs: TInfraRun[] = SEED_RUNS.map((seed, index) => {
    const changes = seed.changeSet === null ? [] : SAMPLE_CHANGE_SETS[seed.changeSet];
    return {
      id: `run-${projectId.slice(0, 6)}-${SEED_RUNS.length - index}`,
      projectId,
      message: seed.message,
      status: seed.status,
      kind: seed.kind,
      trigger: seed.trigger,
      createdAt: minutesAgo(seed.minutes),
      createdBy: seed.createdBy,
      branch: seed.branch ?? "main",
      commitSha: sha(index + 3),
      links: demoInfraRunLinks(settings.vcs?.repository, {
        branch: seed.branch ?? "main",
        commitSha: sha(index + 3),
        pullRequestNumber: seed.pullRequestNumber
      }),
      pullRequestNumber: seed.pullRequestNumber,
      durationSeconds: 38 + index * 11,
      executorName: settings.executor?.name ?? "",
      engineLabel,
      resourceChanges: changes,
      planLog: buildPlanLog(changes, settings),
      applyLog:
        // eslint-disable-next-line no-nested-ternary
        seed.status === InfraRunStatus.Applied
          ? buildApplyLog(changes)
          : seed.errorMessage
            ? buildFailedApplyLog(changes, seed.errorMessage)
            : undefined,
      errorMessage: seed.errorMessage
    };
  });

  const appliedRuns = runs.filter((run) => run.status === InfraRunStatus.Applied);
  const resources = seedResources();

  return {
    projectId,
    runs,
    stateVersions: appliedRuns.map((run, index) => ({
      id: `sv-${run.id}`,
      createdAt: run.createdAt,
      createdBy: run.createdBy,
      runId: run.id,
      resourceCount: resources.length - index,
      sizeBytes: 48_213 - index * 1_927
    })),
    resources,
    outputs: [
      { name: "api_url", type: "string", value: "https://api.acme.dev", sensitive: false },
      { name: "vpc_id", type: "string", value: "vpc-0a1b2c3d4e5f67890", sensitive: false },
      {
        name: "private_subnet_ids",
        type: "list(string)",
        value: '["subnet-04d7a9c1e2b3f5a61", "subnet-09b8e7d6c5a4f3210"]',
        sensitive: false
      },
      {
        name: "database_endpoint",
        type: "string",
        value: "acme-prod-primary.us-east-1.rds.amazonaws.com:5432/app",
        sensitive: true
      }
    ],
    variables: [
      {
        id: "var-1",
        key: "environment",
        category: InfraVariableCategory.Terraform,
        value: "prod",
        sensitive: false,
        hcl: false,
        description: "Deployment environment name",
        updatedAt: minutesAgo(60 * 24 * 21)
      },
      {
        id: "var-2",
        key: "api_desired_count",
        category: InfraVariableCategory.Terraform,
        value: "4",
        sensitive: false,
        hcl: true,
        description: "Number of API tasks",
        updatedAt: minutesAgo(95)
      },
      {
        id: "var-3",
        key: "db_password",
        category: InfraVariableCategory.Terraform,
        value: "demo-database-password",
        sensitive: true,
        hcl: false,
        description: "Primary database password",
        updatedAt: minutesAgo(60 * 24 * 3)
      },
      {
        id: "var-4",
        key: "DATADOG_API_KEY",
        category: InfraVariableCategory.Environment,
        value: "demo-datadog-key",
        sensitive: true,
        hcl: false,
        description: "Datadog provider API key",
        updatedAt: minutesAgo(60 * 24 * 12)
      },
      {
        id: "var-5",
        key: "TF_LOG",
        category: InfraVariableCategory.Environment,
        value: "WARN",
        sensitive: false,
        hcl: false,
        description: "Log verbosity",
        updatedAt: minutesAgo(60 * 24 * 30)
      }
    ],
    credentials: [
      {
        id: "cred-1",
        name: "aws-prod-deployer",
        provider: InfraCredentialProvider.Aws,
        connectionId: "demo-aws-connection",
        connectionName: "acme-aws-prod",
        principal: "arn:aws:iam::481516234200:role/infisical-terraform-deployer",
        region: "us-east-1",
        ttlMinutes: 60,
        phases: ["plan", "apply"],
        lastIssuedAt: minutesAgo(8)
      }
    ],
    settings
  };
};
