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
  // Changing this attribute is what makes the engine replace the resource.
  forcesReplacement?: boolean;
};

export type TInfraResourceChange = {
  address: string;
  type: string;
  provider: string;
  action: InfraChangeAction;
  // Why the engine chose the action, when it gives a reason: a plain create or update has none.
  reason?: string;
  attributes: TInfraAttributeChange[];
};

export type TInfraRun = {
  id: string;
  projectId: string;
  message: string;
  status: InfraRunStatus;
  // The run is applying, but no gateway has started its apply yet.
  isWaitingToApply?: boolean;
  kind: InfraRunKind;
  trigger: InfraRunTrigger;
  createdAt: string;
  createdBy: string;
  branch: string;
  commitSha: string;
  links?: { commit?: string; branch?: string; pullRequest?: string };
  pullRequestNumber?: number;
  durationSeconds: number;
  executorName: string;
  engineLabel: string;
  resourceChanges: TInfraResourceChange[];
  // What the plan holds beyond what resourceChanges shows: changes past the review's limit, and whether some
  // changes are listed without their values. Confirming still applies the whole plan.
  planOmissions?: { changes: number; values: boolean };
  // Set while resourceChanges is empty only because the run's plan has not loaded yet.
  planPending?: boolean;
  // What the plan reported. The run list carries only these; the changes themselves load with the run.
  changeCounts?: { add: number; change: number; destroy: number };
  planLog: string;
  applyLog?: string;
  // False while lines of the run's log are still to be loaded.
  isLogComplete?: boolean;
  errorMessage?: string;
};

export type TInfraStateVersion = {
  id: string;
  createdAt: string;
  createdBy: string;
  runId?: string;
  resourceCount: number;
  sizeBytes: number;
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

export type TInfraVariable = {
  id: string;
  key: string;
  category: InfraVariableCategory;
  value: string;
  sensitive: boolean;
  hcl: boolean;
  description: string;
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
  GitHub = "github"
}

export enum InfraTriggerMode {
  Always = "always",
  Paths = "paths"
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
  // The stack's own branch. Empty follows the branch of the project's repository.
  branch: string;
  triggerMode: InfraTriggerMode;
  triggerPaths: string[];
  autoApply: boolean;
  autoApplyRunTriggers: boolean;
  vcs: TInfraVcsSettings | null;
  stateBackend: TInfraStateBackend;
  lock: {
    lockedBy: string;
    lockedAt: string;
    reason: string;
    /** Absent means the caller's own lock. */
    heldBy?: "caller" | "member" | "run";
    // The run holding the lock, when a run does.
    runId?: string;
  } | null;
};

export type TInfraStackRef = { projectId: string; stackId: string };
// A null stack is the project itself: its variables and the settings every stack shares.
export type TInfraScope = { projectId: string; stackId: string | null };

export type TInfraStack = {
  id: string;
  name: string;
  description: string;
  engineLabel: string;
  workingDirectory: string;
  // The branch its runs track, the project's when the stack names none.
  branch: string;
  isBranchInherited: boolean;
  triggerPaths: string[];
  isLocked: boolean;
  // Absent when the caller may not read runs.
  latestRun: TInfraRun | null;
  createdAt: string;
};

export type TInfraInheritedVariable = TInfraVariable & {
  // The stack has a variable of the same category and key, so runs use that one.
  isOverridden: boolean;
};

export type TCreateInfraStackDTO = { name: string; description: string };

export type TInfraProject = {
  projectId: string;
  stackId: string | null;
  stack: TInfraStack | null;
  stacks: TInfraStack[];
  // Project variables a stack's runs receive. Empty outside a stack.
  inheritedVariables: TInfraInheritedVariable[];
  isPending?: boolean;
  /** Why the project's data could not be read, when it could not. */
  loadError?: string | null;
  // Only what the settings forms are built from, so a denied read elsewhere does not hide them.
  settingsLoadError?: string | null;
  runs: TInfraRun[];
  hasMoreRuns?: boolean;
  isLoadingMoreRuns?: boolean;
  loadMoreRuns?: () => void;
  hasMoreStateVersions?: boolean;
  isLoadingMoreStateVersions?: boolean;
  loadMoreStateVersions?: () => void;
  stateVersions: TInfraStateVersion[];
  resources: TInfraResource[];
  // Every resource in the current state. `resources` can list fewer when the state is very large.
  resourceCount?: number;
  outputs: TInfraOutput[];
  variables: TInfraVariable[];
  credentials: TInfraDynamicCredential[];
  settings: TInfraSettings;
};

export type TStartInfraRunDTO = {
  projectId: string;
  stackId: string;
  message: string;
  kind: InfraRunKind;
  createdBy: string;
};

export type TUpsertInfraVariableDTO = Omit<TInfraVariable, "id" | "updatedAt"> & { id?: string };
export type TUpsertInfraCredentialDTO = Omit<TInfraDynamicCredential, "id" | "lastIssuedAt"> & {
  id?: string;
};

export type TInfraManagerActions = {
  createStack: (projectId: string, stack: TCreateInfraStackDTO) => Promise<{ id: string }>;
  updateStack: (
    stack: TInfraStackRef,
    patch: Partial<Pick<TInfraStack, "name" | "description">>
  ) => Promise<void>;
  // Deletes the stack's state, runs and variables with it. The infrastructure it manages is left as is.
  deleteStack: (stack: TInfraStackRef) => Promise<void>;
  startRun: (dto: TStartInfraRunDTO) => Promise<TInfraRun>;
  confirmRun: (stack: TInfraStackRef, runId: string) => Promise<void>;
  discardRun: (stack: TInfraStackRef, runId: string) => Promise<void>;
  cancelRun: (stack: TInfraStackRef, runId: string) => Promise<void>;
  retryRun: (stack: TInfraStackRef, runId: string) => Promise<TInfraRun>;
  lock: (stack: TInfraStackRef, lockedBy: string, reason: string) => Promise<void>;
  // `force` releases a lock the caller does not hold; forcing a run's lock ends that run.
  unlock: (stack: TInfraStackRef, options: { force: boolean }) => Promise<void>;
  // Makes the file the stack's current state, as a new version.
  importState: (stack: TInfraStackRef, file: File, importedBy: string) => Promise<void>;
  upsertVariable: (scope: TInfraScope, variable: TUpsertInfraVariableDTO) => Promise<void>;
  deleteVariable: (scope: TInfraScope, variableId: string) => Promise<void>;
  // The gateway and the repository are saved on the project, everything else on the scope's stack.
  updateSettings: (scope: TInfraScope, patch: Partial<TInfraSettings>) => Promise<void>;
};
