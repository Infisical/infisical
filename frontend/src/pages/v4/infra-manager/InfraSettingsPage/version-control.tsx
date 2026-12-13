import { useState } from "react";
import { Field, FieldGroup } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Select } from "@infisical/cipher/ui/select";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { Switch } from "@infisical/cipher/ui/switch";
import { TagsInput } from "@infisical/cipher/ui/tags-input";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  INFRA_TRIGGER_MODE_DISPLAY,
  INFRA_VCS_PROVIDER_LABELS,
  InfraTriggerMode,
  InfraVcsProvider,
  type TInfraVcsSettings
} from "@app/hooks/api/infraManager";

import { useProjectScope } from "../../access/project/scope";
import { providerMedia } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";
import { ConnectionField } from "../resources/connection-field";

const VCS_CONNECTION_APP: Record<InfraVcsProvider, AppConnection> = {
  [InfraVcsProvider.GitHub]: AppConnection.GitHub,
  [InfraVcsProvider.GitLab]: AppConnection.GitLab,
  [InfraVcsProvider.Bitbucket]: AppConnection.Bitbucket
};

const REPOSITORY_PLACEHOLDER: Record<InfraVcsProvider, string> = {
  [InfraVcsProvider.GitHub]: "acme/infrastructure",
  [InfraVcsProvider.GitLab]: "acme/platform/infrastructure",
  [InfraVcsProvider.Bitbucket]: "acme/infrastructure"
};

const EMPTY: TInfraVcsSettings = {
  provider: InfraVcsProvider.GitHub,
  connectionId: "",
  connectionName: "",
  repository: "",
  branch: "main",
  triggerMode: InfraTriggerMode.Always,
  triggerPaths: [],
  tagPattern: "v*",
  speculativePlansEnabled: true,
  postPlanComments: true
};

export const VersionControlSettings = () => {
  const { projectId } = useProjectScope();
  const { useWorkspace, actions } = useV4Adapter("infraManager");
  const { settings } = useWorkspace(projectId);
  const initial = { connected: Boolean(settings.vcs), ...(settings.vcs ?? EMPTY) };
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const set = (patch: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...patch }));
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const errors = draft.connected
    ? {
        connection: draft.connectionId ? undefined : "Select a connection",
        repository: /^[\w.-]+(\/[\w.-]+)+$/.test(draft.repository.trim())
          ? undefined
          : "Enter the repository as owner/name.",
        branch: draft.branch.trim() ? undefined : "Required",
        triggerPaths:
          draft.triggerMode === InfraTriggerMode.Paths && draft.triggerPaths.length === 0
            ? "Add at least one path."
            : undefined,
        tagPattern:
          draft.triggerMode === InfraTriggerMode.Tags && !draft.tagPattern.trim()
            ? "Required"
            : undefined
      }
    : {};
  const shown: Partial<
    Record<"connection" | "repository" | "branch" | "triggerPaths" | "tagPattern", string>
  > = submitted ? errors : {};

  return (
    <SettingsCard
      title="Version control"
      description="Connect a repository to start runs from pushes and plan pull requests."
      dirty={dirty}
      onDiscard={() => {
        setDraft(initial);
        setSubmitted(false);
      }}
      onSave={() => {
        setSubmitted(true);
        if (Object.values(errors).some(Boolean))
          throw new Error("Fix the highlighted fields, then save again.");
        const { connected, ...vcs } = draft;
        actions.updateSettings(projectId, {
          vcs: connected
            ? {
                ...vcs,
                repository: vcs.repository.trim(),
                branch: vcs.branch.trim(),
                tagPattern: vcs.tagPattern.trim()
              }
            : null
        });
        setSubmitted(false);
      }}
    >
      <FieldGroup>
        <Switch
          layout="row"
          label="Connect a repository"
          description="Without one, runs start only from the dashboard, API or CLI."
          checked={draft.connected}
          onCheckedChange={(connected) => set({ connected })}
        />
        {draft.connected && (
          <>
            <Field label="Provider">
              <Select
                aria-label="Provider"
                value={draft.provider}
                onChange={(value) =>
                  set({ provider: value as InfraVcsProvider, connectionId: "", connectionName: "" })
                }
                options={Object.values(InfraVcsProvider).map((provider) => ({
                  value: provider,
                  label: INFRA_VCS_PROVIDER_LABELS[provider],
                  media: providerMedia("app-connection", VCS_CONNECTION_APP[provider])
                }))}
              />
            </Field>
            <ConnectionField
              key={draft.provider}
              app={VCS_CONNECTION_APP[draft.provider]}
              value={{ id: draft.connectionId, name: draft.connectionName }}
              error={shown.connection}
              onChange={({ id, name }) => set({ connectionId: id, connectionName: name })}
            />
            <Field label="Repository" error={shown.repository}>
              <Input
                mono
                value={draft.repository}
                placeholder={REPOSITORY_PLACEHOLDER[draft.provider]}
                invalid={Boolean(shown.repository)}
                onChange={(event) => set({ repository: event.target.value })}
              />
            </Field>
            <Field
              label="Branch"
              description="Pushes to this branch start plan and apply runs."
              error={shown.branch}
            >
              <Input
                mono
                value={draft.branch}
                placeholder="main"
                invalid={Boolean(shown.branch)}
                onChange={(event) => set({ branch: event.target.value })}
              />
            </Field>
            <Field label="Start a run on">
              <Select
                aria-label="Start a run on"
                value={draft.triggerMode}
                onChange={(value) => set({ triggerMode: value as InfraTriggerMode })}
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
                description="Glob patterns relative to the repository root. Press Enter to add one."
                error={shown.triggerPaths}
              >
                <TagsInput
                  label="Watched paths"
                  mono
                  placeholder="infra/modules/**"
                  invalid={Boolean(shown.triggerPaths)}
                  value={draft.triggerPaths}
                  onChange={(triggerPaths) => set({ triggerPaths })}
                />
              </Field>
            )}
            {draft.triggerMode === InfraTriggerMode.Tags && (
              <Field label="Tag pattern" error={shown.tagPattern}>
                <Input
                  mono
                  value={draft.tagPattern}
                  placeholder="v*"
                  invalid={Boolean(shown.tagPattern)}
                  onChange={(event) => set({ tagPattern: event.target.value })}
                />
              </Field>
            )}
            <Switch
              layout="row"
              label="Speculative plans on pull requests"
              description="Plan every pull request that targets the branch. These plans can't be applied and don't lock state."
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
