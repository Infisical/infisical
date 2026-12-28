import { useRef, useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Code } from "@infisical/cipher/ui/code";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field, FieldGroup } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Select } from "@infisical/cipher/ui/select";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Switch } from "@infisical/cipher/ui/switch";
import { TagsInput } from "@infisical/cipher/ui/tags-input";
import { useSearch } from "@tanstack/react-router";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  INFRA_STACK_COPY,
  INFRA_TRIGGER_MODE_DISPLAY,
  InfraTriggerMode,
  InfraVcsProvider,
  type TInfraVcsSettings,
  getInfraWorkingDirectoryError
} from "@app/hooks/api/infraManager";

import { useProjectScope } from "../../access/project/scope";
import { useV4Adapter } from "../../data/adapters";
import { ConnectionField } from "../resources/connection-field";
import { InfraLoadError } from "../resources/load-error";
import { useInfraScope } from "../resources/shared";

const EMPTY: TInfraVcsSettings = {
  provider: InfraVcsProvider.GitHub,
  connectionId: "",
  connectionName: "",
  repository: "",
  branch: "main",
  speculativePlansEnabled: true,
  postPlanComments: true
};

// A saved value stays selectable while the list loads or after the installation lost access to it.
const withSaved = (names: string[] | undefined, saved: string) =>
  [...new Set([...(saved ? [saved] : []), ...(names ?? [])])].map((name) => ({
    value: name,
    label: name
  }));

// Watched paths are read from the repository root, so `./envs/prod` is watched as `envs/prod`.
const toDirectory = (value: string) =>
  value
    .trim()
    .split("/")
    .filter((segment) => segment && segment !== ".")
    .join("/");

const loadErrorText = (error: unknown) =>
  error
    ? "Couldn't load the list from GitHub. Check that the GitHub App is still installed."
    : undefined;

const VersionControlSettingsForm = () => {
  const { projectId } = useProjectScope();
  const { useInfraProject, useRepositories, useBranches, actions } = useV4Adapter("infraManager");
  const { settings } = useInfraProject(projectId, null);
  const initial = { connected: Boolean(settings.vcs), ...(settings.vcs ?? EMPTY) };
  const created = useSearch({
    from: "/organizations/$orgId/projects/infra-management/$projectId/settings"
  });
  // Returning from the GitHub authorization flow selects the connection it just created.
  const [draft, setDraft] = useState(
    created.connectionId && created.connectionId !== initial.connectionId
      ? {
          ...initial,
          connected: true,
          connectionId: created.connectionId,
          connectionName: created.connectionName ?? "",
          repository: "",
          branch: ""
        }
      : initial
  );
  const [submitted, setSubmitted] = useState(false);
  const set = (patch: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...patch }));
  const repositories = useRepositories(draft.connected ? draft.connectionId : "");
  const branches = useBranches(
    draft.connected ? draft.connectionId : "",
    draft.connected ? draft.repository : ""
  );
  // A connection's name is a label looked up from its id, so it loading or changing is not an edit.
  const comparable = ({ connectionName: _name, ...rest }: typeof draft) => JSON.stringify(rest);
  const dirty = comparable(draft) !== comparable(initial);
  const errors = draft.connected
    ? {
        connection: draft.connectionId ? undefined : "Select a connection",
        repository: draft.repository ? undefined : "Select a repository",
        branch: draft.branch ? undefined : "Select a branch"
      }
    : {};
  const shown: Partial<Record<"connection" | "repository" | "branch", string>> = submitted
    ? errors
    : {};

  return (
    <SettingsCard
      title="Version control"
      description="Connect the repository that holds this project's configuration, to start runs from pushes and plan pull requests. Each stack picks its own folder, and can track another branch."
      dirty={dirty}
      onDiscard={() => {
        setDraft(initial);
        setSubmitted(false);
      }}
      onSave={async () => {
        setSubmitted(true);
        if (Object.values(errors).some(Boolean))
          throw new Error("Fix the highlighted fields, then save again.");
        const { connected, ...vcs } = draft;
        await actions.updateSettings({ projectId, stackId: null }, { vcs: connected ? vcs : null });
        setSubmitted(false);
      }}
    >
      <FieldGroup>
        <Switch
          layout="row"
          label="Connect a repository"
          description="Runs read their code from this repository. Without one, no run can start."
          checked={draft.connected}
          onCheckedChange={(connected) => set({ connected })}
        />
        {draft.connected && (
          <>
            <ConnectionField
              app={AppConnection.GitHubIac}
              value={{ id: draft.connectionId, name: draft.connectionName }}
              error={shown.connection}
              onChange={({ id, name }) =>
                set(
                  id === draft.connectionId
                    ? { connectionName: name }
                    : { connectionId: id, connectionName: name, repository: "", branch: "" }
                )
              }
            />
            <Field
              label="Repository"
              description="The repositories the GitHub App installation can access."
              error={shown.repository ?? loadErrorText(repositories.error)}
            >
              <Combobox
                label="Repository"
                mono
                placeholder="Select a repository"
                searchPlaceholder="Search repositories"
                emptyText="The installation has no access to any repository."
                options={withSaved(repositories.data, draft.repository)}
                value={draft.repository}
                loading={repositories.isPending}
                invalid={Boolean(shown.repository)}
                disabledReason={draft.connectionId ? undefined : "Select a connection first"}
                onChange={(repository) => {
                  if (repository !== draft.repository) set({ repository, branch: "" });
                }}
              />
            </Field>
            <Field
              label="Default branch"
              description="Stacks track this branch unless they name another. Pushes to a stack's branch start its runs."
              error={shown.branch ?? loadErrorText(branches.error)}
            >
              <Combobox
                label="Branch"
                mono
                placeholder="Select a branch"
                searchPlaceholder="Search branches"
                options={withSaved(branches.data, draft.branch)}
                value={draft.branch}
                loading={branches.isPending}
                invalid={Boolean(shown.branch)}
                disabledReason={draft.repository ? undefined : "Select a repository first"}
                onChange={(branch) => set({ branch })}
              />
            </Field>
            <Switch
              layout="row"
              label="Speculative plans on pull requests"
              description="Plan every pull request that targets a stack's branch. These plans can't be applied and don't lock state."
              checked={draft.speculativePlansEnabled}
              onCheckedChange={(speculativePlansEnabled) => set({ speculativePlansEnabled })}
            />
            {draft.speculativePlansEnabled && (
              <Switch
                layout="row"
                label="Comment the plan on the pull request"
                description="Post a summary of what would change, with a link to the full plan."
                checked={draft.postPlanComments}
                onCheckedChange={(postPlanComments) => set({ postPlanComments })}
              />
            )}
          </>
        )}
      </FieldGroup>
    </SettingsCard>
  );
};

export const RunBehaviorSettingsForm = () => {
  const { projectId, stackId } = useInfraScope();
  const { useInfraProject, actions } = useV4Adapter("infraManager");
  const { settings } = useInfraProject(projectId, stackId);
  const [autoApply, setAutoApply] = useState(settings.autoApply);

  return (
    <SettingsCard
      title="Run behavior"
      description="What happens when a run's plan finishes, however the run was started."
      dirty={autoApply !== settings.autoApply}
      onDiscard={() => setAutoApply(settings.autoApply)}
      onSave={() => actions.updateSettings({ projectId, stackId }, { autoApply })}
    >
      <Switch
        layout="row"
        label="Auto-apply"
        description="Apply a successful plan without waiting for someone to confirm it, including the run a merged pull request starts. A plan on an open pull request is never applied, and destroy runs always wait."
        checked={autoApply}
        onCheckedChange={setAutoApply}
      />
    </SettingsCard>
  );
};

export const StackSourceSettingsForm = () => {
  const { projectId, stackId } = useInfraScope();
  const { useInfraProject, useBranches, actions } = useV4Adapter("infraManager");
  const { settings } = useInfraProject(projectId, stackId);
  const { vcs } = settings;
  // The working directory is always watched, so it is shown beside the paths instead of as one of them.
  const initial = {
    workingDirectory: settings.workingDirectory,
    branch: settings.branch,
    triggerMode: settings.triggerMode,
    triggerPaths: settings.triggerPaths.filter(
      (path) => path !== toDirectory(settings.workingDirectory)
    )
  };
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  // A stack given its first working directory watches it, unless the trigger was chosen by hand.
  const followsDirectoryAtFirst =
    !toDirectory(settings.workingDirectory) && settings.triggerMode === InfraTriggerMode.Always;
  const followsDirectory = useRef(followsDirectoryAtFirst);
  const set = (patch: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...patch }));
  const directory = toDirectory(draft.workingDirectory);
  const branches = useBranches(vcs?.connectionId ?? "", vcs?.repository ?? "");
  // Paths are stored only for the paths trigger.
  const watchedPaths = (value: typeof draft) => {
    if (value.triggerMode !== InfraTriggerMode.Paths) return [];
    const own = toDirectory(value.workingDirectory);
    return [...new Set([...(own ? [own] : []), ...value.triggerPaths])];
  };
  const comparable = (value: typeof draft) =>
    JSON.stringify({ ...value, triggerPaths: watchedPaths(value) });
  const errors = {
    workingDirectory: getInfraWorkingDirectoryError(draft.workingDirectory),
    triggerPaths:
      draft.triggerMode === InfraTriggerMode.Paths && watchedPaths(draft).length === 0
        ? "Add at least one path, or set a working directory."
        : undefined
  };
  const shown: Partial<typeof errors> = submitted ? errors : {};

  return (
    <SettingsCard
      title="Source"
      description={
        vcs
          ? `Where this stack's configuration lives in ${vcs.repository}, and which pushes start a run.`
          : "Where this stack's configuration lives once the project has a repository connected."
      }
      dirty={comparable(draft) !== comparable(initial)}
      onDiscard={() => {
        setDraft(initial);
        followsDirectory.current = followsDirectoryAtFirst;
        setSubmitted(false);
      }}
      onSave={async () => {
        setSubmitted(true);
        if (Object.values(errors).some(Boolean))
          throw new Error("Fix the highlighted fields, then save again.");
        await actions.updateSettings(
          { projectId, stackId },
          {
            ...draft,
            workingDirectory: draft.workingDirectory.trim(),
            triggerPaths: watchedPaths(draft)
          }
        );
        followsDirectory.current =
          followsDirectory.current &&
          !toDirectory(draft.workingDirectory) &&
          draft.triggerMode === InfraTriggerMode.Always;
        setSubmitted(false);
      }}
    >
      <FieldGroup>
        <Field
          label="Working directory"
          optional
          description="The directory in the repository that holds this stack's configuration. Leave empty to use the repository root."
          error={shown.workingDirectory}
        >
          <Input
            mono
            invalid={Boolean(shown.workingDirectory)}
            value={draft.workingDirectory}
            placeholder="infra/environments/prod"
            onChange={(event) => {
              const workingDirectory = event.target.value;
              const followed = toDirectory(workingDirectory)
                ? InfraTriggerMode.Paths
                : InfraTriggerMode.Always;
              set({
                workingDirectory,
                ...(followsDirectory.current ? { triggerMode: followed } : {})
              });
            }}
          />
        </Field>
        <Field label="Branch" optional description={INFRA_STACK_COPY.branchHint(vcs?.branch ?? "")}>
          <Combobox
            label="Branch"
            mono
            clearable
            placeholder={vcs?.branch || "Select a branch"}
            searchPlaceholder="Search branches"
            options={withSaved(branches.data, draft.branch)}
            value={draft.branch}
            loading={Boolean(vcs) && branches.isPending}
            disabledReason={vcs ? undefined : "Connect a repository on the project first"}
            onChange={(branch) => set({ branch: branch ?? "" })}
          />
        </Field>
        <Field label="Start a run on">
          {/* v4-check-ignore select-option-count -- one entry per InfraTriggerMode, which has two */}
          <Select
            aria-label="Start a run on"
            value={draft.triggerMode}
            onChange={(value) => {
              followsDirectory.current = false;
              set({ triggerMode: value as InfraTriggerMode });
            }}
            options={Object.values(InfraTriggerMode).map((mode) => ({
              value: mode,
              label: INFRA_TRIGGER_MODE_DISPLAY[mode].label,
              description: INFRA_TRIGGER_MODE_DISPLAY[mode].description
            }))}
          />
        </Field>
        {draft.triggerMode === InfraTriggerMode.Paths && (
          <Field
            label="Watched paths"
            description={
              directory
                ? "The working directory is always watched. Add other files or directories relative to the repository root, such as shared modules. Press Enter to add one."
                : "Files or directories relative to the repository root. A directory matches everything under it. Press Enter to add one."
            }
            error={shown.triggerPaths}
          >
            {directory && (
              <div className="mb-2 flex items-center justify-between gap-3">
                <Code>{directory}</Code>
                <Badge tone="outline">Working directory</Badge>
              </div>
            )}
            <TagsInput
              label="Watched paths"
              mono
              placeholder="infra/modules"
              invalid={Boolean(shown.triggerPaths)}
              value={draft.triggerPaths.filter((path) => path !== directory)}
              onChange={(triggerPaths) => set({ triggerPaths })}
            />
          </Field>
        )}
      </FieldGroup>
    </SettingsCard>
  );
};

// The form reads its initial values once, so it mounts only after the settings have loaded.
export const VersionControlSettings = () => {
  const { projectId } = useProjectScope();
  const { isPending, settingsLoadError: loadError } = useV4Adapter("infraManager").useInfraProject(
    projectId,
    null
  );
  if (isPending) return <Skeleton height={240} />;
  // A form built from settings that failed to load would save defaults over the real ones.
  if (loadError) return <InfraLoadError message={loadError} />;
  return <VersionControlSettingsForm />;
};
