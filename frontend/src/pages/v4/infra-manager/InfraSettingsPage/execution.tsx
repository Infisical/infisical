import { useState } from "react";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field, FieldGroup } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Select } from "@infisical/cipher/ui/select";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { Switch } from "@infisical/cipher/ui/switch";

import { INFRA_ENGINE_DISPLAY, InfraEngine } from "@app/hooks/api/infraManager";

import { useProjectScope } from "../../access/project/scope";
import { useV4Adapter } from "../../data/adapters";
import { GatewayPicker } from "../../networking/gateway-picker";

export const ExecutionSettings = () => {
  const { projectId } = useProjectScope();
  const { useWorkspace, actions } = useV4Adapter("infraManager");
  const networking = useV4Adapter("networking");
  const { settings } = useWorkspace(projectId);
  const { data: gateways } = networking.useGateways();
  const { data: pools } = networking.usePools();
  const initial = {
    engine: settings.engine,
    engineVersion: settings.engineVersion,
    customImage: settings.customImage,
    customCommand: settings.customCommand,
    gatewayId: settings.executor?.gatewayId ?? null,
    gatewayPoolId: settings.executor?.gatewayPoolId ?? null,
    workingDirectory: settings.workingDirectory,
    autoApply: settings.autoApply,
    autoApplyRunTriggers: settings.autoApplyRunTriggers
  };
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const set = (patch: Partial<typeof draft>) => setDraft((current) => ({ ...current, ...patch }));
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const isCustom = draft.engine === InfraEngine.Custom;
  // The seeded demo gateway isn't one the gateway API returns, so the picker can't list it.
  const isSavedExecutorUnlisted =
    Boolean(settings.executor?.gatewayId) &&
    draft.gatewayId === settings.executor?.gatewayId &&
    !gateways?.some((gateway) => gateway.id === draft.gatewayId);
  const errors = {
    executor: !draft.gatewayId && !draft.gatewayPoolId ? "Select a gateway to run on" : undefined,
    customImage: isCustom && !draft.customImage.trim() ? "Required" : undefined,
    customCommand: isCustom && !draft.customCommand.trim() ? "Required" : undefined
  };
  const shown: Partial<typeof errors> = submitted ? errors : {};

  return (
    <SettingsCard
      title="Execution"
      description="Where runs execute and which engine plans and applies your configuration."
      dirty={dirty}
      onDiscard={() => {
        setDraft(initial);
        setSubmitted(false);
      }}
      onSave={() => {
        setSubmitted(true);
        if (Object.values(errors).some(Boolean))
          throw new Error("Fix the highlighted fields, then save again.");
        const { gatewayId, gatewayPoolId, ...rest } = draft;
        const name =
          pools?.find((pool) => pool.id === gatewayPoolId)?.name ??
          gateways?.find((gateway) => gateway.id === gatewayId)?.name ??
          settings.executor?.name ??
          "";
        actions.updateSettings(projectId, {
          ...rest,
          customImage: rest.customImage.trim(),
          customCommand: rest.customCommand.trim(),
          workingDirectory: rest.workingDirectory.trim(),
          executor: { gatewayId, gatewayPoolId, name }
        });
        setSubmitted(false);
      }}
    >
      <FieldGroup>
        <Field
          label="Executor gateway"
          description={
            isSavedExecutorUnlisted
              ? `Runs execute on ${settings.executor?.name ?? "the saved gateway"}. Pick another gateway or pool to change it.`
              : "Runs execute on this gateway or gateway pool, inside your network."
          }
          error={shown.executor}
        >
          <GatewayPicker
            label="Executor gateway"
            required
            allowIndividualGateways
            invalid={Boolean(shown.executor)}
            value={{
              gatewayId: isSavedExecutorUnlisted ? null : draft.gatewayId,
              gatewayPoolId: draft.gatewayPoolId
            }}
            onChange={(value) => set(value)}
          />
        </Field>
        <Field label="Engine">
          <Select
            aria-label="Engine"
            value={draft.engine}
            onChange={(value) => {
              const engine = value as InfraEngine;
              set({ engine, engineVersion: INFRA_ENGINE_DISPLAY[engine].versions[0] ?? "" });
            }}
            options={Object.values(InfraEngine).map((engine) => ({
              value: engine,
              label: INFRA_ENGINE_DISPLAY[engine].label,
              description: INFRA_ENGINE_DISPLAY[engine].description
            }))}
          />
        </Field>
        {isCustom ? (
          <>
            <Field
              label="Container image"
              description="The gateway pulls this image for every run."
              error={shown.customImage}
            >
              <Input
                mono
                value={draft.customImage}
                placeholder="ghcr.io/acme/terragrunt:0.67.4"
                invalid={Boolean(shown.customImage)}
                onChange={(event) => set({ customImage: event.target.value })}
              />
            </Field>
            <Field
              label="Command"
              description="Runs with plan and apply as its first argument."
              error={shown.customCommand}
            >
              <Input
                mono
                value={draft.customCommand}
                placeholder="terragrunt"
                invalid={Boolean(shown.customCommand)}
                onChange={(event) => set({ customCommand: event.target.value })}
              />
            </Field>
          </>
        ) : (
          <Field label="Version">
            <Combobox
              label="Version"
              value={draft.engineVersion}
              onChange={(engineVersion) => set({ engineVersion })}
              options={INFRA_ENGINE_DISPLAY[draft.engine].versions.map((version) => ({
                value: version,
                label: version
              }))}
            />
          </Field>
        )}
        <Field
          label="Working directory"
          optional
          description="The directory in the repository that holds this project's configuration."
        >
          <Input
            mono
            value={draft.workingDirectory}
            placeholder="infra/environments/prod"
            onChange={(event) => set({ workingDirectory: event.target.value })}
          />
        </Field>
        <Switch
          layout="row"
          label="Auto-apply"
          description="Apply a successful plan without waiting for someone to confirm it. Destroy runs always wait."
          checked={draft.autoApply}
          onCheckedChange={(autoApply) => set({ autoApply })}
        />
        {draft.autoApply && (
          <Switch
            layout="row"
            label="Auto-apply API runs"
            description="Also apply runs started through the API or CLI without confirmation."
            checked={draft.autoApplyRunTriggers}
            onCheckedChange={(autoApplyRunTriggers) => set({ autoApplyRunTriggers })}
          />
        )}
      </FieldGroup>
    </SettingsCard>
  );
};
