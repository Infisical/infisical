import { useMemo, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field } from "@infisical/cipher/ui/field";
import { Stack } from "@infisical/cipher/ui/layout";
import { SettingsCard, useAutosave } from "@infisical/cipher/ui/settings-card";
import axios from "axios";

import {
  OrgPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import type { TAnthropicModel, TOrgAiConfig } from "@app/hooks/api/ai/types";
import { AppConnection } from "@app/hooks/api/appConnections/enums";

import { useOrgPermission } from "../../access/permissions";
import { errorMessage, failed, saved as savedToast } from "../../access/toast";
import { useOrgConnectionCreateAction } from "../../components/connection-create-action";
import { providerMedia } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";

const latestModelPerFamily = (models: TAnthropicModel[], keepId: string) => {
  const newestFirst = [...models].sort((a, b) =>
    (b.createdAt ?? "").localeCompare(a.createdAt ?? "")
  );
  const seenFamilies = new Set<string>();
  return newestFirst.filter((model) => {
    if (!model.family) return true;
    const isFirstOfFamily = !seenFamilies.has(model.family);
    seenFamilies.add(model.family);
    return isFirstOfFamily || model.id === keepId;
  });
};

const modelsErrorText = (error: unknown) => {
  const message: unknown = axios.isAxiosError(error) ? error.response?.data?.message : undefined;
  if (typeof message === "string") return message;
  return error instanceof Error
    ? error.message
    : "Couldn't list this connection's models. Check its API key.";
};

type Selection = { connectionId: string; model: string };

const TurnOffDialog = ({
  open,
  onOpenChange,
  onTurnedOff
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onTurnedOff: () => void;
}) => {
  const updateConfig = useV4Adapter("orgSettings").useUpdateAiConfig();
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent tone="danger" confirmText="confirm" pending={updateConfig.isPending}>
        <AlertDialogHeader>
          <AlertDialogTitle>Turn off AI features?</AlertDialogTitle>
          <AlertDialogDescription>
            Every AI check in your auto-approval rules stops passing. Requests those rules would
            have approved wait for approvers, and on policies without approvers they&apos;re
            rejected.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={async (event) => {
              event.preventDefault();
              try {
                await updateConfig.mutateAsync({ connectionId: null, model: null });
              } catch (error) {
                failed("Failed to turn off AI features", error);
                return;
              }
              onTurnedOff();
              onOpenChange(false);
              savedToast("AI features turned off");
            }}
          >
            Turn off
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const ConnectionField = ({
  config,
  value,
  canEdit,
  onChange
}: {
  config: TOrgAiConfig | null | undefined;
  value: string;
  canEdit: boolean;
  onChange: (connectionId: string) => void;
}) => {
  const settings = useV4Adapter("orgSettings");
  const { data: connections = [], isPending } = settings.useAnthropicConnections();
  const create = useOrgConnectionCreateAction({
    app: canEdit ? AppConnection.Anthropic : undefined,
    onCreated: (connection) => onChange(connection.id)
  });
  const saved = config ? [{ id: config.connectionId, name: config.connectionName }] : [];
  const options = [...connections, ...create.created, ...saved]
    .filter((entry, index, all) => all.findIndex((other) => other.id === entry.id) === index)
    .map((connection) => ({
      value: connection.id,
      label: connection.name,
      media: providerMedia("app-connection", AppConnection.Anthropic)
    }));
  return (
    <>
      <Field label="Anthropic connection">
        <Combobox
          label="Anthropic connection"
          placeholder="Select an Anthropic connection"
          options={options}
          value={value}
          loading={isPending}
          disabled={!canEdit}
          footer={create.footer}
          onValueChange={onChange}
        />
      </Field>
      {create.sheet}
    </>
  );
};

const modelBlock = (canEdit: boolean, connectionId: string, loadFailed: boolean) => {
  if (!canEdit) return "Your role doesn't allow editing settings";
  if (!connectionId) return "Select an Anthropic connection first";
  return loadFailed ? "Models couldn't be loaded for this connection" : undefined;
};

const ModelField = ({
  connectionId,
  value,
  canEdit,
  onChange
}: {
  connectionId: string;
  value: string;
  canEdit: boolean;
  onChange: (model: string) => void;
}) => {
  const { data, isPending, error } = useV4Adapter("orgSettings").useAnthropicModels(connectionId);
  const latest = latestModelPerFamily(data ?? [], value);
  const isKept = !value || !data || latest.some((option) => option.id === value);
  const options = [
    ...latest.map((option) => ({ value: option.id, label: option.displayName })),
    ...(isKept ? [] : [{ value, label: value }])
  ];
  return (
    <Field label="Model" error={error ? modelsErrorText(error) : undefined}>
      <Combobox
        label="Model"
        value={value}
        placeholder={connectionId && isPending ? "Loading models" : "Select a model"}
        disabledReason={modelBlock(canEdit, connectionId, Boolean(error))}
        invalid={Boolean(error)}
        options={options}
        onValueChange={onChange}
      />
    </Field>
  );
};

const turnOffBlock = (canEdit: boolean, saving: boolean) => {
  if (!canEdit) return "Your role doesn't allow editing settings";
  return saving ? "Wait for the model to finish saving" : undefined;
};

const AiModelCard = ({ config, canEdit }: { config: TOrgAiConfig | null; canEdit: boolean }) => {
  const updateConfig = useV4Adapter("orgSettings").useUpdateAiConfig();
  const [turningOff, setTurningOff] = useState(false);
  const storedConnectionId = config?.connectionId ?? "";
  const storedModel = config?.model ?? "";
  const stored = useMemo(
    () => ({ connectionId: storedConnectionId, model: storedModel }),
    [storedConnectionId, storedModel]
  );
  const autosave = useAutosave<Selection>({
    value: stored,
    errorMessage: "Failed to save the AI model",
    onSave: (next) => updateConfig.mutateAsync(next)
  });
  const { connectionId, model } = autosave.value;
  return (
    <>
      <SettingsCard
        title="Model selection"
        description="The model Infisical uses for AI features, such as AI checks in auto-approval rules."
        saveStatus={autosave.status}
        actions={
          config && (
            <Button
              variant="outline"
              size="sm"
              disabledReason={turnOffBlock(canEdit, autosave.pending)}
              onClick={() => setTurningOff(true)}
            >
              Turn off
            </Button>
          )
        }
      >
        <Stack gap={16}>
          <ConnectionField
            config={config}
            value={connectionId}
            canEdit={canEdit}
            onChange={(next) => autosave.edit({ connectionId: next, model: "" })}
          />
          <ModelField
            connectionId={connectionId}
            value={model}
            canEdit={canEdit}
            onChange={(next) => autosave.save({ connectionId, model: next })}
          />
        </Stack>
      </SettingsCard>
      <TurnOffDialog
        open={turningOff}
        onOpenChange={setTurningOff}
        onTurnedOff={() => autosave.edit({ connectionId: "", model: "" })}
      />
    </>
  );
};

export const OrgAiModel = () => {
  const { permission } = useOrgPermission();
  const { data: config, isPending, error, refetch } = useV4Adapter("orgSettings").useAiConfig();
  if (isPending) return <SettingsCard title="Model selection" loading />;
  if (error)
    return (
      <SettingsCard title="Model selection">
        <Alert
          tone="bad"
          title="Couldn't load model selection"
          actions={
            <Button variant="outline" size="sm" onClick={() => refetch()}>
              Retry
            </Button>
          }
        >
          {errorMessage(error)}
        </Alert>
      </SettingsCard>
    );
  return (
    <AiModelCard
      config={config ?? null}
      canEdit={permission.can(OrgPermissionActions.Edit, OrgPermissionSubjects.Settings)}
    />
  );
};
