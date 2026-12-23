import { useState } from "react";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field, FieldGroup } from "@infisical/cipher/ui/field";
import { Select } from "@infisical/cipher/ui/select";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Switch } from "@infisical/cipher/ui/switch";

import { AWS_REGIONS } from "@app/helpers/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  INFRA_AWS_COPY,
  INFRA_AWS_DEFAULTS,
  INFRA_AWS_SESSION_DURATIONS,
  type TInfraAwsCredentials,
  type TInfraScope
} from "@app/hooks/api/infraManager";

import { useV4Adapter } from "../../data/adapters";
import { ConnectionField } from "../resources/connection-field";
import { InfraLoadError } from "../resources/load-error";
import { useInfraScope } from "../resources/shared";

type Draft = TInfraAwsCredentials & { enabled: boolean; separatePlan: boolean };

const toDraft = (saved: TInfraAwsCredentials | null): Draft => ({
  ...(saved ?? INFRA_AWS_DEFAULTS),
  enabled: Boolean(saved),
  separatePlan: Boolean(saved?.planConnectionId)
});

const comparable = (draft: Draft) =>
  JSON.stringify(
    draft.enabled
      ? { ...draft, planConnectionId: draft.separatePlan ? draft.planConnectionId : "" }
      : { enabled: false }
  );

const REGION_OPTIONS = AWS_REGIONS.map(({ name, slug }) => ({
  value: slug,
  label: slug,
  description: name
}));

const AwsCredentialsForm = ({
  scope,
  saved,
  hasProjectCredentials
}: {
  scope: TInfraScope;
  saved: TInfraAwsCredentials | null;
  hasProjectCredentials: boolean;
}) => {
  const isStack = Boolean(scope.stackId);
  const { awsCredentialActions, useAvailableConnections } = useV4Adapter("infraManager");
  const { data: connections } = useAvailableConnections(AppConnection.AWS, scope.projectId);
  const initial = toDraft(saved);
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const named = (id: string) => ({
    id,
    name: connections?.find((entry) => entry.id === id)?.name ?? (id ? "AWS connection" : "")
  });
  const errors = draft.enabled
    ? {
        connection: draft.connectionId ? undefined : INFRA_AWS_COPY.connectionRequired,
        planConnection:
          draft.separatePlan && !draft.planConnectionId
            ? INFRA_AWS_COPY.connectionRequired
            : undefined
      }
    : {};
  const shown: typeof errors = submitted ? errors : {};

  return (
    <SettingsCard
      title={INFRA_AWS_COPY.title}
      description={
        isStack
          ? INFRA_AWS_COPY.stackDescription(hasProjectCredentials)
          : INFRA_AWS_COPY.projectDescription
      }
      dirty={comparable(draft) !== comparable(initial)}
      onDiscard={() => {
        setDraft(initial);
        setSubmitted(false);
      }}
      onSave={async () => {
        setSubmitted(true);
        if (Object.values(errors).some(Boolean))
          throw new Error("Fix the highlighted fields, then save again.");
        const { enabled, separatePlan, ...credentials } = draft;
        if (enabled) {
          await awsCredentialActions.save(scope, {
            ...credentials,
            planConnectionId: separatePlan ? credentials.planConnectionId : ""
          });
        } else {
          await awsCredentialActions.remove(scope);
        }
        setSubmitted(false);
      }}
    >
      <FieldGroup>
        <Switch
          layout="row"
          label={isStack ? INFRA_AWS_COPY.stackToggle : INFRA_AWS_COPY.projectToggle}
          description={INFRA_AWS_COPY.projectToggleDescription}
          checked={draft.enabled}
          onCheckedChange={(enabled) => set({ enabled })}
        />
        {draft.enabled && (
          <>
            <ConnectionField
              app={AppConnection.AWS}
              value={named(draft.connectionId)}
              description={INFRA_AWS_COPY.connectionHint}
              error={shown.connection}
              onChange={({ id }) => set({ connectionId: id })}
            />
            <Field label={INFRA_AWS_COPY.regionLabel} description={INFRA_AWS_COPY.regionHint}>
              <Combobox
                label={INFRA_AWS_COPY.regionLabel}
                mono
                placeholder="Select a region"
                searchPlaceholder="Search regions"
                options={REGION_OPTIONS}
                value={draft.region}
                onChange={(region) => set({ region })}
              />
            </Field>
            <Field label={INFRA_AWS_COPY.sessionLabel} description={INFRA_AWS_COPY.sessionHint}>
              <Select
                aria-label={INFRA_AWS_COPY.sessionLabel}
                value={String(draft.sessionDurationSeconds)}
                onChange={(value) => set({ sessionDurationSeconds: Number(value) })}
                options={INFRA_AWS_SESSION_DURATIONS.map(({ seconds, label }) => ({
                  value: String(seconds),
                  label
                }))}
              />
            </Field>
            <Switch
              layout="row"
              label="Plan with a separate connection"
              description={INFRA_AWS_COPY.planConnectionHint}
              checked={draft.separatePlan}
              onCheckedChange={(separatePlan) => set({ separatePlan })}
            />
            {draft.separatePlan && (
              <ConnectionField
                app={AppConnection.AWS}
                value={named(draft.planConnectionId)}
                error={shown.planConnection}
                onChange={({ id }) => set({ planConnectionId: id })}
              />
            )}
          </>
        )}
      </FieldGroup>
    </SettingsCard>
  );
};

export const AwsCredentialsSettings = () => {
  const { projectId, stackId } = useInfraScope();
  const { useAwsCredentials } = useV4Adapter("infraManager");
  const own = useAwsCredentials({ projectId, stackId });
  const project = useAwsCredentials({ projectId, stackId: null });
  if (own.isPending || project.isPending) return <Skeleton height={240} />;
  if (own.error || project.error)
    return (
      <InfraLoadError message="Couldn't load the AWS credentials settings. Reload the page." />
    );
  return (
    <AwsCredentialsForm
      // The form reads its initial values once, so a save remounts it on what was saved.
      key={JSON.stringify(own.data)}
      scope={{ projectId, stackId }}
      saved={own.data ?? null}
      hasProjectCredentials={Boolean(project.data)}
    />
  );
};
