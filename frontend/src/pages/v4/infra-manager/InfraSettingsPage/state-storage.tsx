import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Field, FieldGroup } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Select } from "@infisical/cipher/ui/select";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { InfraStateBackendType } from "@app/hooks/api/infraManager";

import { useProjectScope } from "../../access/project/scope";
import { RegionCombobox } from "../../components/region-combobox";
import { useV4Adapter } from "../../data/adapters";
import { ConnectionField } from "../resources/connection-field";

export const StateStorageSettings = () => {
  const { projectId } = useProjectScope();
  const { useWorkspace, actions } = useV4Adapter("infraManager");
  const { settings, stateVersions } = useWorkspace(projectId);
  const initial = {
    ...settings.stateBackend,
    retainVersions: String(settings.stateBackend.retainVersions)
  };
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const set = (patch: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...patch }));
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const isS3 = draft.type === InfraStateBackendType.S3;
  const retain = Number(draft.retainVersions);
  const errors = {
    connection: isS3 && !draft.connectionId ? "Select a connection" : undefined,
    bucket:
      isS3 && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(draft.bucket.trim())
        ? "Enter a valid S3 bucket name."
        : undefined,
    region: isS3 && !draft.region ? "Select a region" : undefined,
    retainVersions:
      !Number.isInteger(retain) || retain < 1 || retain > 1000
        ? "Enter a whole number from 1 to 1000."
        : undefined
  };
  const shown: Partial<typeof errors> = submitted ? errors : {};

  return (
    <SettingsCard
      title="State storage"
      description="Where this project's state versions are stored."
      dirty={dirty}
      onDiscard={() => {
        setDraft(initial);
        setSubmitted(false);
      }}
      onSave={() => {
        setSubmitted(true);
        if (Object.values(errors).some(Boolean))
          throw new Error("Fix the highlighted fields, then save again.");
        actions.updateSettings(projectId, {
          stateBackend: {
            ...draft,
            bucket: draft.bucket.trim(),
            keyPrefix: draft.keyPrefix.trim(),
            retainVersions: retain
          }
        });
        setSubmitted(false);
      }}
    >
      <FieldGroup>
        <Field label="Storage">
          <Select
            aria-label="Storage"
            value={draft.type}
            onChange={(value) => set({ type: value as InfraStateBackendType })}
            options={[
              {
                value: InfraStateBackendType.Managed,
                label: "Infisical",
                description: "Infisical stores and encrypts every state version for you."
              },
              {
                value: InfraStateBackendType.S3,
                label: "Your S3 bucket",
                description: "State versions are written to a bucket in your AWS account."
              }
            ]}
          />
        </Field>
        {isS3 && (
          <>
            <ConnectionField
              app={AppConnection.AWS}
              value={{ id: draft.connectionId, name: draft.connectionName }}
              description="Its credentials read and write state objects in the bucket."
              error={shown.connection}
              onChange={({ id, name }) => set({ connectionId: id, connectionName: name })}
            />
            <Field label="Region" error={shown.region}>
              <RegionCombobox
                value={draft.region}
                invalid={Boolean(shown.region)}
                onChange={(region) => set({ region })}
              />
            </Field>
            <Field label="Bucket" error={shown.bucket}>
              <Input
                mono
                value={draft.bucket}
                placeholder="acme-terraform-state"
                autoComplete="off"
                invalid={Boolean(shown.bucket)}
                onChange={(event) => set({ bucket: event.target.value })}
              />
            </Field>
            <Field
              label="Key prefix"
              optional
              description="State versions are written under this prefix."
            >
              <Input
                mono
                value={draft.keyPrefix}
                placeholder="infisical/prod-core"
                autoComplete="off"
                onChange={(event) => set({ keyPrefix: event.target.value })}
              />
            </Field>
          </>
        )}
        <Field
          label="Versions to keep"
          description="Older state versions are deleted once this many are stored."
          error={shown.retainVersions}
        >
          <Input
            inputMode="numeric"
            value={draft.retainVersions}
            invalid={Boolean(shown.retainVersions)}
            onChange={(event) => set({ retainVersions: event.target.value })}
          />
        </Field>
        {draft.type !== settings.stateBackend.type && stateVersions.length > 0 && (
          <Alert tone="warn" title="Existing state versions stay where they are">
            {`The ${stateVersions.length} versions already stored aren't copied. The next apply writes a new version to the new storage.`}
          </Alert>
        )}
      </FieldGroup>
    </SettingsCard>
  );
};
