export enum InfraRunStatus {
  Pending = "pending",
  Planning = "planning",
  NeedsConfirmation = "needs-confirmation",
  Applying = "applying",
  Applied = "applied",
  PlannedAndFinished = "planned-and-finished",
  Errored = "errored",
  Discarded = "discarded",
  Canceled = "canceled"
}

export enum InfraRunKind {
  PlanAndApply = "plan-and-apply",
  Speculative = "speculative",
  Destroy = "destroy"
}

export enum InfraRunTrigger {
  VcsPush = "vcs-push",
  PullRequest = "pull-request",
  Manual = "manual",
  Api = "api"
}

export enum InfraChangeAction {
  Create = "create",
  Update = "update",
  Delete = "delete",
  Replace = "replace"
}

export type TInfraAttributeChange = {
  key: string;
  before: string | null;
  after: string | null;
  sensitive?: boolean;
};

export type TInfraResourceChange = {
  address: string;
  type: string;
  provider: string;
  action: InfraChangeAction;
  attributes: TInfraAttributeChange[];
};

export type TInfraRun = {
  id: string;
  projectId: string;
  message: string;
  status: InfraRunStatus;
  kind: InfraRunKind;
  trigger: InfraRunTrigger;
  createdAt: string;
  createdBy: string;
  branch: string;
  commitSha: string;
  pullRequestNumber?: number;
  durationSeconds: number;
  executorName: string;
  engineLabel: string;
  resourceChanges: TInfraResourceChange[];
  planLog: string;
  applyLog?: string;
  errorMessage?: string;
};

export type TInfraStateVersion = {
  id: string;
  serial: number;
  createdAt: string;
  createdBy: string;
  runId?: string;
  resourceCount: number;
  sizeBytes: number;
  engineLabel: string;
};

export type TInfraResource = {
  address: string;
  type: string;
  name: string;
  provider: string;
  module: string;
  updatedAt: string;
  attributes: Record<string, string>;
};

export type TInfraOutput = {
  name: string;
  type: string;
  value: string;
  sensitive: boolean;
};

export enum InfraVariableCategory {
  Terraform = "terraform",
  Environment = "env"
}

export enum InfraVariableSource {
  Static = "static",
  InfisicalSecret = "infisical-secret"
}

export type TInfraVariable = {
  id: string;
  key: string;
  category: InfraVariableCategory;
  source: InfraVariableSource;
  value: string;
  sensitive: boolean;
  hcl: boolean;
  description: string;
  secretRef?: {
    projectName: string;
    environment: string;
    secretPath: string;
    secretKey: string;
  };
  updatedAt: string;
};

export enum InfraCredentialProvider {
  Aws = "aws",
  Gcp = "gcp",
  Azure = "azure"
}

export type TInfraDynamicCredential = {
  id: string;
  name: string;
  provider: InfraCredentialProvider;
  connectionId: string;
  connectionName: string;
  // AWS role ARN, GCP service account email or Azure client ID
  principal: string;
  region: string;
  ttlMinutes: number;
  phases: ("plan" | "apply")[];
  lastIssuedAt: string | null;
};

export enum InfraVcsProvider {
  GitHub = "github",
  GitLab = "gitlab",
  Bitbucket = "bitbucket"
}

export enum InfraTriggerMode {
  Always = "always",
  Paths = "paths",
  Tags = "tags"
}

export enum InfraStateBackendType {
  Managed = "managed",
  S3 = "s3"
}

export enum InfraEngine {
  OpenTofu = "opentofu",
  Terraform = "terraform",
  Custom = "custom"
}

// Runs execute on a gateway (or a gateway pool) deployed in the customer's network.
export type TInfraExecutor = {
  gatewayId: string | null;
  gatewayPoolId: string | null;
  name: string;
};

export type TInfraVcsSettings = {
  provider: InfraVcsProvider;
  connectionId: string;
  connectionName: string;
  repository: string;
  branch: string;
  triggerMode: InfraTriggerMode;
  triggerPaths: string[];
  tagPattern: string;
  speculativePlansEnabled: boolean;
  postPlanComments: boolean;
};

export type TInfraStateBackend = {
  type: InfraStateBackendType;
  connectionId: string;
  connectionName: string;
  bucket: string;
  region: string;
  keyPrefix: string;
  retainVersions: number;
};

export type TInfraSettings = {
  engine: InfraEngine;
  engineVersion: string;
  // Only used by the custom engine.
  customImage: string;
  customCommand: string;
  executor: TInfraExecutor | null;
  workingDirectory: string;
  autoApply: boolean;
  autoApplyRunTriggers: boolean;
  vcs: TInfraVcsSettings | null;
  stateBackend: TInfraStateBackend;
  lock: { lockedBy: string; lockedAt: string; reason: string } | null;
};

export type TInfraWorkspace = {
  projectId: string;
  runs: TInfraRun[];
  stateVersions: TInfraStateVersion[];
  resources: TInfraResource[];
  outputs: TInfraOutput[];
  variables: TInfraVariable[];
  credentials: TInfraDynamicCredential[];
  settings: TInfraSettings;
};

export type TStartInfraRunDTO = {
  projectId: string;
  message: string;
  kind: InfraRunKind;
  createdBy: string;
};

export type TUpsertInfraVariableDTO = Omit<TInfraVariable, "id" | "updatedAt"> & { id?: string };
export type TUpsertInfraCredentialDTO = Omit<TInfraDynamicCredential, "id" | "lastIssuedAt"> & {
  id?: string;
};
