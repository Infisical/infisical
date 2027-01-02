import {
  InfraChangeAction,
  InfraCredentialProvider,
  InfraRunKind,
  InfraRunStatus,
  InfraRunTrigger,
  InfraTriggerMode,
  InfraVariableCategory,
  InfraVcsProvider,
  TInfraProject,
  TInfraRun,
  TInfraSettings
} from "./types";

// Why the changes shown for a run are not the whole plan, or null when they are.
export const getInfraPlanOmissionNotice = (
  run: Pick<TInfraRun, "planOmissions">
): string | null => {
  const { changes = 0, values = false } = run.planOmissions ?? {};
  if (!changes && !values) return null;
  const parts = [
    changes
      ? `${changes.toLocaleString("en-US")} more resource ${changes === 1 ? "change is" : "changes are"} not listed.`
      : "",
    values ? "Some changes are listed without their values." : ""
  ].filter(Boolean);
  return `${parts.join(" ")} The plan is too large to show in full, and confirming applies all of it. Review the plan log for the rest.`;
};

// Shown when a state holds more resources than its summary lists, or null when every resource is listed.
export const getInfraResourceListNotice = (
  project: Pick<TInfraProject, "resources" | "resourceCount">
): string | null =>
  project.resourceCount !== undefined && project.resourceCount > project.resources.length
    ? `Showing ${project.resources.length.toLocaleString("en-US")} of ${project.resourceCount.toLocaleString("en-US")} resources. The state is too large to list every resource here; download it to see the rest.`
    : null;

// Matches the server's limit on a state file.
export const INFRA_STATE_MAX_BYTES = 64 * 1024 * 1024;

export const INFRA_STATE_IMPORT_COPY = {
  action: "Import state",
  tooLarge: "The file is larger than the 64 MB limit for a state file.",
  overwriteTitle: "Replace the current state?",
  overwriteDescription: (fileName: string) =>
    `${fileName} becomes the current state, and the next run plans against it. The state you have now stays in the version history. If the file doesn't match your real infrastructure, the next apply can create duplicates or destroy resources.`,
  success: "State imported",
  failure: "Couldn't import state"
};

export type InfraTone = "success" | "info" | "warning" | "danger" | "neutral";

export const INFRA_RUN_STATUS_DISPLAY: Record<InfraRunStatus, { label: string; tone: InfraTone }> =
  {
    [InfraRunStatus.Pending]: { label: "Waiting", tone: "neutral" },
    [InfraRunStatus.Planning]: { label: "Planning", tone: "info" },
    [InfraRunStatus.NeedsConfirmation]: {
      label: "Needs Confirmation",
      tone: "warning"
    },
    [InfraRunStatus.Applying]: { label: "Applying", tone: "info" },
    [InfraRunStatus.Applied]: { label: "Applied", tone: "success" },
    [InfraRunStatus.PlannedAndFinished]: { label: "Planned", tone: "success" },
    [InfraRunStatus.Errored]: { label: "Errored", tone: "danger" },
    [InfraRunStatus.Discarded]: { label: "Discarded", tone: "neutral" },
    [InfraRunStatus.Canceled]: { label: "Canceled", tone: "neutral" }
  };

export const INFRA_RUN_KIND_LABELS: Record<InfraRunKind, string> = {
  [InfraRunKind.PlanAndApply]: "Plan and apply",
  [InfraRunKind.Speculative]: "Speculative plan",
  [InfraRunKind.Destroy]: "Destroy"
};

export const INFRA_RUN_KIND_DESCRIPTIONS: Record<InfraRunKind, string> = {
  [InfraRunKind.PlanAndApply]: "Plans the changes, then applies them once confirmed.",
  [InfraRunKind.Speculative]: "Plans the changes without applying them or locking state.",
  [InfraRunKind.Destroy]: "Plans the removal of every resource this project manages."
};

export const INFRA_RUN_TRIGGER_LABELS: Record<InfraRunTrigger, string> = {
  [InfraRunTrigger.VcsPush]: "Push",
  [InfraRunTrigger.PullRequest]: "Pull request",
  [InfraRunTrigger.Manual]: "Manual",
  [InfraRunTrigger.Api]: "API"
};

export const INFRA_CHANGE_ACTION_DISPLAY: Record<
  InfraChangeAction,
  { label: string; symbol: string; tone: InfraTone }
> = {
  [InfraChangeAction.Create]: { label: "Create", symbol: "+", tone: "success" },
  [InfraChangeAction.Update]: { label: "Update", symbol: "~", tone: "warning" },
  [InfraChangeAction.Delete]: { label: "Destroy", symbol: "-", tone: "danger" },
  [InfraChangeAction.Replace]: {
    label: "Replace",
    symbol: "-/+",
    tone: "danger"
  }
};

export const INFRA_VCS_PROVIDER_LABELS: Record<InfraVcsProvider, string> = {
  [InfraVcsProvider.GitHub]: "GitHub"
};

export const INFRA_CREDENTIAL_PROVIDER_DISPLAY: Record<
  InfraCredentialProvider,
  { label: string; principalLabel: string; principalPlaceholder: string }
> = {
  [InfraCredentialProvider.Aws]: {
    label: "AWS",
    principalLabel: "Role ARN",
    principalPlaceholder: "arn:aws:iam::123456789012:role/terraform-deployer"
  },
  [InfraCredentialProvider.Gcp]: {
    label: "GCP",
    principalLabel: "Service Account Email",
    principalPlaceholder: "terraform@my-project.iam.gserviceaccount.com"
  },
  [InfraCredentialProvider.Azure]: {
    label: "Azure",
    principalLabel: "Client ID",
    principalPlaceholder: "00000000-0000-0000-0000-000000000000"
  }
};

export const INFRA_TRIGGER_MODE_DISPLAY: Record<
  InfraTriggerMode,
  { label: string; description: string }
> = {
  [InfraTriggerMode.Always]: {
    label: "Any change",
    description: "Every push to the stack's branch starts a run."
  },
  [InfraTriggerMode.Paths]: {
    label: "Changes in watched paths",
    description: "A push starts a run only when it changes a file under one of these paths."
  }
};

export const isInfraRunRetryable = (run: Pick<TInfraRun, "status">) =>
  [InfraRunStatus.Errored, InfraRunStatus.Discarded, InfraRunStatus.Canceled].includes(run.status);

export type TInfraRunSectionId = "plan" | "changes" | "apply";

export type TInfraRunSection = {
  id: TInfraRunSectionId;
  title: string;
  status: string;
  tone: InfraTone;
  isRunning: boolean;
  isOpen: boolean;
};

export type TInfraRunWait = {
  status: string;
  title: string;
  description: string;
  // The run to finish, confirm or discard first. Absent when a member locked the stack, or the run is not loaded.
  blockingRun?: TInfraRun;
  blockingRunId?: string;
  // Discarding the blocking run starts this one: nothing else stands between it and the gateway.
  startsOnDiscard?: boolean;
};

const RUNNER_WAIT: TInfraRunWait = {
  status: "Waiting for an available runner",
  title: "This run is waiting for an available runner",
  description: "It starts once the project's gateway is online and has room for another run."
};

// What a run that is not executing waits for, or null when it is not waiting. Pull request plans ignore the lock.
export const getInfraRunWait = (
  run: Pick<TInfraRun, "id" | "status" | "kind" | "createdAt" | "isWaitingToApply">,
  lock: TInfraSettings["lock"],
  runs: TInfraRun[]
): TInfraRunWait | null => {
  if (run.status === InfraRunStatus.Applying && run.isWaitingToApply) {
    return {
      status: "Waiting to apply",
      title: "This run is waiting to apply",
      description:
        "The apply starts once the project's gateway is online and has room for it, ahead of any waiting plans. The stack stays locked for this run until then."
    };
  }
  if (run.status !== InfraRunStatus.Pending) return null;
  if (run.kind === InfraRunKind.Speculative || !lock) return RUNNER_WAIT;
  if (lock.heldBy !== "run") {
    return {
      status: "Waiting for the stack to unlock",
      title: "This run is waiting for the stack to be unlocked",
      description: `${lock.lockedBy} locked the stack${lock.reason ? `: ${lock.reason}` : "."} The run starts once it is unlocked.`
    };
  }
  if (!lock.runId || lock.runId === run.id) return RUNNER_WAIT;
  const blockingRun = runs.find((candidate) => candidate.id === lock.runId);
  return {
    status: "Waiting for another run",
    title: "This run is waiting for another run",
    description:
      blockingRun?.status === InfraRunStatus.NeedsConfirmation
        ? "An earlier run finished its plan and is waiting for confirmation. This run starts once that one is applied or discarded."
        : "An earlier run on this stack is still in progress. This run starts once that one finishes.",
    blockingRun,
    blockingRunId: lock.runId,
    // Gateways pick up queued runs oldest first, so a discard starts whichever run has waited longest.
    startsOnDiscard:
      blockingRun?.status === InfraRunStatus.NeedsConfirmation &&
      !runs.some(
        (candidate) =>
          candidate.id !== run.id &&
          candidate.status === InfraRunStatus.Pending &&
          candidate.kind !== InfraRunKind.Speculative &&
          candidate.createdAt < run.createdAt
      )
  };
};

// The run page reads top to bottom in the order a run happens. Each section opens when the run reaches it.
export const getInfraRunSections = (
  run: Pick<TInfraRun, "status" | "applyLog" | "changeCounts">,
  wait?: TInfraRunWait | null
): TInfraRunSection[] => {
  const { status } = run;
  const reachedApply = Boolean(run.applyLog);
  // A run can fail or be canceled after its plan finished without ever applying, e.g. when its lock is force-unlocked.
  const hasPlan =
    ![InfraRunStatus.Pending, InfraRunStatus.Planning].includes(status) &&
    (reachedApply ||
      Boolean(run.changeCounts) ||
      ![InfraRunStatus.Errored, InfraRunStatus.Canceled].includes(status));

  const plan: TInfraRunSection = {
    id: "plan",
    title: "Plan",
    status: "Finished",
    tone: "success",
    isRunning: false,
    isOpen: false
  };
  if (status === InfraRunStatus.Pending)
    Object.assign(plan, {
      status: wait?.status ?? RUNNER_WAIT.status,
      tone: "neutral",
      isOpen: true
    });
  else if (status === InfraRunStatus.Planning)
    Object.assign(plan, {
      status: "Running",
      tone: "info",
      isRunning: true,
      isOpen: true
    });
  else if (!hasPlan)
    Object.assign(plan, {
      status: status === InfraRunStatus.Canceled ? "Canceled" : "Failed",
      tone: status === InfraRunStatus.Canceled ? "neutral" : "danger",
      isOpen: true
    });

  const sections = [plan];
  if (!hasPlan) return sections;

  let changesStatus = "Planned";
  if (status === InfraRunStatus.NeedsConfirmation) changesStatus = "Needs confirmation";
  else if (status === InfraRunStatus.Discarded) changesStatus = "Discarded";

  sections.push({
    id: "changes",
    title: "Changes",
    status: changesStatus,
    tone: status === InfraRunStatus.NeedsConfirmation ? "warning" : "neutral",
    isRunning: false,
    isOpen: !reachedApply && status !== InfraRunStatus.Applying
  });

  if (status === InfraRunStatus.Applying || reachedApply) {
    const apply: TInfraRunSection = {
      id: "apply",
      title: "Apply",
      status: "Finished",
      tone: "success",
      isRunning: false,
      isOpen: true
    };
    if (status === InfraRunStatus.Applying && wait)
      Object.assign(apply, { status: wait.status, tone: "neutral" });
    else if (status === InfraRunStatus.Applying)
      Object.assign(apply, {
        status: "Running",
        tone: "info",
        isRunning: true
      });
    else if (status === InfraRunStatus.Errored)
      Object.assign(apply, { status: "Failed", tone: "danger" });
    else if (status === InfraRunStatus.Canceled)
      Object.assign(apply, { status: "Canceled", tone: "neutral" });
    sections.push(apply);
  }
  return sections;
};

export const isInfraRunActive = (run: Pick<TInfraRun, "status">) =>
  [InfraRunStatus.Pending, InfraRunStatus.Planning, InfraRunStatus.Applying].includes(run.status);

export const formatInfraRelativeTime = (iso: string | null) => {
  if (!iso) return "Never";
  const seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "Just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
};

export const formatInfraBytes = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export const formatInfraDuration = (seconds: number) => {
  if (!seconds) return "-";
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

// The server's rules for a working directory, checked before a save that also changes the repository so the two
// are never half-applied.
export const getInfraWorkingDirectoryError = (value: string) => {
  const directory = value.trim().replace(/^\/+|\/+$/g, "");
  if (directory.length > 512) return "Working directory cannot be longer than 512 characters";
  if (directory.split("/").includes("..")) return "Working directory cannot contain '..'";
  return undefined;
};

// Terraform variable names may contain hyphens; environment variable names may not.
export const infraVariableKeyError = (category: InfraVariableCategory, key: string) => {
  if (category === InfraVariableCategory.Terraform)
    return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)
      ? undefined
      : "Use letters, numbers, underscores and hyphens, starting with a letter or underscore.";
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
    ? undefined
    : "Use letters, numbers and underscores, starting with a letter or underscore.";
};

export const INFRA_UNMARK_SENSITIVE_ERROR =
  "Enter a new value to make this variable non-sensitive. The stored value stays hidden.";

export enum InfraSetupStep {
  Repository = "repository",
  Executor = "executor",
  FirstRun = "first-run"
}

export type TInfraSetupStep = {
  step: InfraSetupStep;
  title: string;
  description: string;
  isComplete: boolean;
};

export const getInfraStartRunSetupBlocker = (
  settings: Pick<TInfraSettings, "vcs" | "executor">
) => {
  if (!settings.vcs) return "Connect a repository in Settings first.";
  if (!settings.executor) return "Choose a gateway to run on in Settings first.";
  return null;
};

/** The steps a new project needs before it can run, or null once they are done or while they cannot be known. */
export const getInfraSetupSteps = ({
  settings,
  runs,
  isPending,
  loadError,
  settingsLoadError
}: Pick<TInfraProject, "settings" | "runs" | "isPending" | "loadError" | "settingsLoadError">):
  | TInfraSetupStep[]
  | null => {
  if (isPending || loadError || settingsLoadError) return null;
  const steps = [
    {
      step: InfraSetupStep.Repository,
      title: "Connect a repository",
      description: "Runs plan and apply the configuration in a GitHub repository.",
      isComplete: Boolean(settings.vcs)
    },
    {
      step: InfraSetupStep.Executor,
      title: "Choose a gateway",
      description: "Runs execute on a gateway deployed in your network.",
      isComplete: Boolean(settings.executor)
    },
    {
      step: InfraSetupStep.FirstRun,
      title: "Start your first run",
      description: "A run plans your configuration and, once confirmed, applies it.",
      isComplete: runs.length > 0
    }
  ];
  return steps.every((step) => step.isComplete) ? null : steps;
};

// Matches the server's rule for a stack name.
export const getInfraStackNameError = (name: string) => {
  if (!name) return "Enter a name";
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)
    ? undefined
    : "Use up to 64 letters, numbers, hyphens and underscores, starting with a letter or number.";
};

export const INFRA_STACK_COPY = {
  listDescription:
    "Each stack plans and applies one configuration, with its own state, lock, runs and variables.",
  emptyTitle: "No stacks yet",
  emptyDescription:
    "Create a stack for each configuration this project manages, such as prod and staging.",
  nameHint:
    "For example prod, staging or a customer name. Shown in the stack list and on GitHub checks.",
  deleteTitle: (name: string) => `Delete stack ${name}?`,
  deleteDescription:
    "Its state, state history, runs and variables are deleted and can't be recovered. The infrastructure it manages is not destroyed; run a destroy first if you want it removed.",
  projectVariablesDescription:
    "Shared by every stack in this project. A stack variable with the same key replaces the project's value in that stack's runs.",
  stackVariablesDescription:
    "Passed to this stack's runs, along with the project's shared variables. A variable here replaces a shared variable with the same key.",
  inheritedDescription: "Set in the project's settings and passed to this stack's runs.",
  branchHint: (projectBranch: string) =>
    projectBranch
      ? `Leave empty to follow the project's branch (${projectBranch}).`
      : "Leave empty to follow the project's branch."
};
