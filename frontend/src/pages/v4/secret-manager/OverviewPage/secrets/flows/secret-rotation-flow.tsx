import { useRef, useState } from "react";
import { Controller, type FieldValues, FormProvider, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { TilePicker } from "@infisical/cipher/patterns/tile-picker";
import { useScheme } from "@infisical/cipher/scope";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Media } from "@infisical/cipher/ui/item";
import { Stack } from "@infisical/cipher/ui/layout";
import { MultiStep, type MultiStepStep } from "@infisical/cipher/ui/multi-step";
import { Switch } from "@infisical/cipher/ui/switch";
import { SmallText } from "@infisical/cipher/ui/text";
import { TimeInput } from "@infisical/cipher/ui/time-input";

import {
  ProjectPermissionSecretRotationActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import type { AppConnection as ApiAppConnection } from "@app/hooks/api/appConnections/enums";

import { useProjectPermission } from "../../../../access/permissions";
import { failed } from "../../../../access/toast";
import { useAlertMembers } from "../../../../cert-manager/SettingsPage/alert-members";
import { useConnectionCreateAction } from "../../../../components/connection-create-action";
import { ProviderIcon, providerIconPath } from "../../../../components/provider-icon";
import { providerMedia } from "../../../../components/provider-label";
import { useV4Adapter } from "../../../../data/adapters";
import type { Resource } from "../../secrets-model";
import { useCreateBlock } from "../row-actions/permissions";
import {
  buildProjectAdminsChannel,
  canManageFailureAlert,
  FAILURE_ALERT_FIELDS,
  failureAlertDefaults,
  failureAlertReviewItems,
  failureAlertSchema,
  ROTATION_FAILURE_ALERT,
  type TSavedFailureAlert,
  useSaveFailureAlert
} from "../secret-sync/failure-alert";
import { FailureAlertFields } from "../secret-sync/failure-alert-fields";
import { ROTATION_DESCRIPTIONS } from "./provider-descriptions";
import { ReviewSection, RotationField, TextField, useRotationForm } from "./secret-rotation/fields";
import {
  appConnectionName,
  DEFAULT_ROTATION_INTERVAL,
  nextRotationFrom,
  ROTATION_TEMPLATES,
  type RotationConnection,
  type RotationEnvironment,
  rotationFormValues,
  type RotationResource,
  rotationSecretsMapping,
  rotationTypeOf
} from "./secret-rotation/model";
import { ROTATION_VIEWS } from "./secret-rotation/registry";
import {
  type AppConnection,
  getSecretRotationConnectionApps,
  IS_ROTATION_DUAL_CREDENTIALS,
  SECRET_ROTATION_MAP,
  SecretRotation,
  SecretRotationV2FormSchema
} from "./secret-rotation/schemas";

export type { RotationResource };

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: string;
  environments: { value: string; label: string }[];
  environment?: string;
  secretPath: string;
  resources: Resource[];
  onCreate?: (resource: RotationResource) => Promise<boolean>;
  rotation?: RotationResource;
  onUpdate?: (rotation: RotationResource) => Promise<boolean>;
  failureAlert?: TSavedFailureAlert;
  failureAlertUnavailable?: boolean;
};

type AlertProps = {
  canManage: boolean;
  unavailable?: boolean;
  rotationId?: string;
  alertId?: string;
};

const FORM_STEPS = [
  {
    name: "Configuration",
    title: "Configure the rotation",
    fields: [
      "isAutoRotationEnabled",
      "environment",
      "rotationInterval",
      "connection",
      "rotateAtUtc"
    ]
  },
  {
    name: "Parameters",
    title: "Set provider parameters",
    fields: ["parameters", "temporaryParameters"]
  },
  {
    name: "Mappings",
    title: "Map generated credentials",
    fields: ["secretsMapping"]
  },
  {
    name: "Details",
    title: "Add rotation details",
    fields: ["name", "description"]
  },
  {
    name: "Alerts",
    title: "Failure alert",
    fields: FAILURE_ALERT_FIELDS
  },
  {
    name: "Review",
    title: "Review the rotation",
    fields: []
  }
];

const docsHref = (type: SecretRotation) =>
  `https://infisical.com/docs/documentation/platform/secret-rotation/${type}`;

const getRotateAtLocal = ({ hours, minutes }: { hours: number; minutes: number }) => {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hours, minutes, 0, 0)
  );
};
const pad = (value: number) => String(value).padStart(2, "0");

function ProviderLogo({ type, size = "md" }: { type: SecretRotation; size?: "sm" | "md" }) {
  const theme = useScheme();
  const { image, name } = SECRET_ROTATION_MAP[type];
  return (
    <Media size={size}>
      <img
        src={providerIconPath(image, theme ?? "light")}
        alt={`${name} logo`}
        width={20}
        height={20}
      />
    </Media>
  );
}

function ProviderSelect({ onSelect }: { onSelect: (type: SecretRotation) => void }) {
  const items = Object.values(SecretRotation)
    .sort((first, second) =>
      SECRET_ROTATION_MAP[first].name.localeCompare(SECRET_ROTATION_MAP[second].name)
    )
    .map((type) => {
      const apps = getSecretRotationConnectionApps(type).map(appConnectionName);
      return {
        value: type,
        title: SECRET_ROTATION_MAP[type].name,
        description: ROTATION_DESCRIPTIONS[type],
        corner: apps.join(" or "),
        media: <ProviderIcon icon={SECRET_ROTATION_MAP[type].image} alt="" size="fill" />,
        keywords: [type, ...apps]
      };
    });
  return (
    <TilePicker
      items={items}
      mediaStyle="logo"
      onSelect={(type) => onSelect(type as SecretRotation)}
      searchLabel="Search secret rotation providers"
      searchPlaceholder="Search providers..."
      noun="providers"
    />
  );
}

function ConfigurationFields({
  isUpdate,
  project,
  environments,
  addedConnections,
  onCreateConnection
}: {
  isUpdate: boolean;
  project: string;
  environments?: RotationEnvironment[];
  addedConnections: RotationConnection[];
  onCreateConnection: (connection: RotationConnection) => void;
}) {
  const { control, getValues, setValue } = useRotationForm();
  const [type, isAutoRotationEnabled] = useWatch({
    control,
    name: ["type", "isAutoRotationEnabled"]
  }) as [SecretRotation, boolean];
  const apps = getSecretRotationConnectionApps(type);
  const app = apps[0];
  const loaded = useV4Adapter("secrets").useAvailableConnections(
    apps.map((entry) => entry as string as ApiAppConnection),
    project
  );
  const available = [
    ...loaded.connections.map(({ id, name, app: connectionApp }) => ({
      id,
      name,
      app: connectionApp as string as AppConnection
    })),
    ...addedConnections
  ].filter(
    (connection, index, all) =>
      apps.includes(connection.app) &&
      all.findIndex((entry) => entry.id === connection.id) === index
  );
  const resetConnectionTargets = () => {
    if (
      type !== SecretRotation.GitLabServiceAccountToken &&
      type !== SecretRotation.GitLabGroupAccessToken
    )
      return;
    setValue("parameters.groupId", "");
    if (type === SecretRotation.GitLabServiceAccountToken)
      setValue("parameters.serviceAccountId", "");
  };
  const create = useConnectionCreateAction(project, {
    app: isUpdate ? undefined : (app as string as ApiAppConnection),
    onCreated: (created) => {
      const connection = {
        id: created.id,
        name: created.name,
        app: created.app as string as AppConnection
      };
      onCreateConnection(connection);
      setValue("connection", connection, { shouldValidate: true, shouldDirty: true });
      resetConnectionTargets();
    }
  });
  const connectionLabel = apps.length > 1 ? "Connection" : `${appConnectionName(app)} Connection`;
  return (
    <Stack gap={16}>
      {!isUpdate && environments && (
        <Controller
          control={control}
          name="environment"
          render={({ field, fieldState: { error } }) => (
            <RotationField label="Environment" error={error?.message}>
              <Combobox
                label="Environment"
                value={field.value?.id ?? ""}
                onValueChange={(id) =>
                  field.onChange(environments.find((environment) => environment.id === id))
                }
                options={environments.map((environment) => ({
                  value: environment.id,
                  label: environment.name
                }))}
                placeholder="Select an environment..."
                invalid={Boolean(error)}
              />
            </RotationField>
          )}
        />
      )}
      <Controller
        control={control}
        name="connection"
        render={({ field, fieldState: { error } }) => (
          <RotationField
            label={connectionLabel}
            help={
              isUpdate ? undefined : (
                <DocumentationLink
                  href={`https://infisical.com/docs/integrations/app-connections/${field.value?.app ?? app}`}
                  subject={`${connectionLabel} permissions`}
                />
              )
            }
            error={error?.message ?? error?.root?.message}
            description={isUpdate ? "Cannot be updated" : undefined}
          >
            <Combobox
              label={connectionLabel}
              value={field.value?.id ?? ""}
              selectedLabel={field.value?.name}
              onValueChange={(id) => {
                field.onChange(
                  available.find((entry) => entry.id === id) ??
                    (getValues("connection")?.id === id ? getValues("connection") : undefined)
                );
                resetConnectionTargets();
              }}
              options={available.map((connection) => ({
                value: connection.id,
                label: connection.name,
                meta: apps.length > 1 ? appConnectionName(connection.app) : undefined,
                media: providerMedia("app-connection", connection.app as string as ApiAppConnection)
              }))}
              placeholder="Select connection..."
              emptyText={`No ${apps.map(appConnectionName).join(" or ")} connections yet.`}
              invalid={Boolean(error)}
              disabled={isUpdate}
              loading={loaded.isPending}
              footer={create.footer}
            />
          </RotationField>
        )}
      />
      {create.sheet}
      <TextField
        name="rotationInterval"
        label="Rotation Interval (In Days)"
        placeholder="30"
        type="number"
      />
      <Controller
        control={control}
        name="rotateAtUtc"
        render={({ field, fieldState: { error } }) => {
          const local = getRotateAtLocal(field.value);
          return (
            <RotationField label="Rotate At (Local Time)" error={error?.message}>
              <TimeInput
                ref={field.ref}
                value={`${pad(local.getHours())}:${pad(local.getMinutes())}`}
                onBlur={field.onBlur}
                onChange={(time) => {
                  if (!time) return;
                  const [hours, minutes] = time.split(":").map((part) => parseInt(part, 10));
                  const selected = new Date();
                  selected.setHours(hours, minutes, 0, 0);
                  const next = { hours: selected.getUTCHours(), minutes: selected.getUTCMinutes() };
                  if (next.hours === field.value.hours && next.minutes === field.value.minutes)
                    return;
                  field.onChange(next);
                }}
              />
            </RotationField>
          );
        }}
      />
      <Controller
        control={control}
        name="isAutoRotationEnabled"
        render={({ field }) => (
          <Switch
            ref={field.ref}
            layout="row"
            label={`Auto-Rotation ${field.value ? "Enabled" : "Disabled"}`}
            description={field.value ? undefined : "You can still rotate secrets manually."}
            checked={Boolean(field.value)}
            onCheckedChange={field.onChange}
          />
        )}
      />
      {!IS_ROTATION_DUAL_CREDENTIALS[type] && isAutoRotationEnabled && (
        <Alert tone="warn">
          {/* v4-check-ignore bare-provider-name -- the provider name opens a sentence */}
          {SECRET_ROTATION_MAP[type].name} rotates a single credential set, so auto-rotation can
          interrupt services that use it. Turn it off if you need continuity.{" "}
          <a
            href="https://infisical.com/docs/documentation/platform/secret-rotation/overview#how-rotation-works"
            target="_blank"
            rel="noopener noreferrer"
          >
            Read more
          </a>
          .
        </Alert>
      )}
    </Stack>
  );
}

function DetailsFields() {
  return (
    <Stack gap={16}>
      <TextField
        name="name"
        label="Name"
        placeholder="my-secret-rotation"
        description="Must be slug-friendly"
      />
      <TextField
        name="description"
        label="Description"
        optional
        placeholder="Describe the purpose of this rotation..."
        multiline
        rows={4}
      />
    </Stack>
  );
}

function ReviewFields({ project, alert }: { project: string; alert: AlertProps }) {
  const { control } = useRotationForm();
  const members = useAlertMembers(project);
  const values = useWatch({ control }) as FieldValues;
  const type = values.type as SecretRotation;
  const TypeReview = ROTATION_VIEWS[type].Review;
  const interval = Number(values.rotationInterval);
  const local = getRotateAtLocal(values.rotateAtUtc);
  const hours = local.getHours() % 12 || 12;
  return (
    <Stack gap={24}>
      <ReviewSection
        label="Configuration"
        items={[
          ["Connection", values.connection?.name],
          ["Environment", values.environment?.name],
          ["Secret Path", values.secretPath],
          ["Rotation Interval", `${values.rotationInterval} Day${interval > 1 ? "s" : ""}`],
          [
            "Rotate At",
            `${hours}:${pad(local.getMinutes())} ${local.getHours() < 12 ? "AM" : "PM"}`
          ]
        ]}
      />
      <TypeReview />
      <ReviewSection
        label="Details"
        items={[
          ["Name", values.name],
          ["Description", values.description]
        ]}
      />
      <ReviewSection
        label="Failure alert"
        items={
          alert.unavailable
            ? [
                [
                  ROTATION_FAILURE_ALERT.reviewLabel,
                  "Not loaded. Saving leaves the alert unchanged."
                ]
              ]
            : failureAlertReviewItems({
                enabled: Boolean(values.isFailureAlertEnabled),
                channels: values.channels ?? [],
                canManage: alert.canManage,
                members,
                target: ROTATION_FAILURE_ALERT
              })
        }
      />
    </Stack>
  );
}

function RotationStep({
  index,
  type,
  isUpdate,
  project,
  environments,
  addedConnections,
  onCreateConnection,
  alert
}: {
  index: number;
  type: SecretRotation;
  isUpdate: boolean;
  project: string;
  environments: RotationEnvironment[];
  addedConnections: RotationConnection[];
  onCreateConnection: (connection: RotationConnection) => void;
  alert: AlertProps;
}) {
  const Views = ROTATION_VIEWS[type];
  if (index === 0)
    return (
      <ConfigurationFields
        isUpdate={isUpdate}
        environments={environments}
        project={project}
        addedConnections={addedConnections}
        onCreateConnection={onCreateConnection}
      />
    );
  if (index === 1)
    return (
      <Stack gap={16}>
        <Views.Parameters />
      </Stack>
    );
  if (index === 2)
    return (
      <Stack gap={16}>
        <Views.Mappings />
      </Stack>
    );
  if (index === 3) return <DetailsFields />;
  if (index === 4)
    return (
      <FailureAlertFields
        projectId={project}
        resourceId={alert.rotationId}
        alertId={alert.alertId}
        canManage={alert.canManage}
        unavailable={alert.unavailable}
        target={ROTATION_FAILURE_ALERT}
      />
    );
  return <ReviewFields project={project} alert={alert} />;
}

const defaultsFor = (
  type: SecretRotation,
  secretPath: string,
  environment?: RotationEnvironment
): FieldValues => ({
  type,
  isAutoRotationEnabled: IS_ROTATION_DUAL_CREDENTIALS[type],
  rotationInterval: DEFAULT_ROTATION_INTERVAL,
  rotateAtUtc: { hours: 0, minutes: 0 },
  environment,
  secretPath,
  parameters: ROTATION_TEMPLATES[type].parameters,
  secretsMapping: { ...ROTATION_TEMPLATES[type].secretsMapping }
});

export function SecretRotationFlow({
  open,
  onOpenChange,
  project,
  environments,
  environment,
  secretPath,
  resources,
  onCreate,
  rotation,
  onUpdate,
  failureAlert,
  failureAlertUnavailable
}: Props) {
  const [savedAlert] = useState(failureAlert);
  const isUpdate = Boolean(rotation);
  const { permission } = useProjectPermission(project);
  const saveFailureAlert = useSaveFailureAlert();
  const rotationEnvironments = environments.map((entry) => ({
    id: entry.value,
    slug: entry.value,
    name: entry.label
  }));
  const [type, setType] = useState<SecretRotation | null>(
    rotation ? rotationTypeOf(rotation) : null
  );
  const [step, setStep] = useState(0);
  const closing = useRef(false);
  const [discard, setDiscard] = useState<"close" | "provider" | null>(null);
  const [addedConnections, setAddedConnections] = useState<RotationConnection[]>([]);
  const form = useForm<FieldValues>({
    resolver: zodResolver(SecretRotationV2FormSchema(isUpdate).and(failureAlertSchema(savedAlert))),
    defaultValues: rotation
      ? {
          ...rotationFormValues(
            rotation,
            resources,
            rotationEnvironments.find((entry) => entry.slug === rotation.environment) ?? {
              id: rotation.environment,
              slug: rotation.environment,
              name: rotation.environment
            }
          ),
          ...failureAlertDefaults(project, savedAlert)
        }
      : undefined,
    mode: "onChange",
    reValidateMode: "onChange"
  });
  const { isDirty } = form.formState;
  const select = (next: SecretRotation) => {
    form.reset({
      ...defaultsFor(
        next,
        secretPath,
        rotationEnvironments.find((entry) => entry.slug === environment)
      ),
      isFailureAlertEnabled: true,
      channels: [buildProjectAdminsChannel(project)]
    });
    setStep(0);
    setType(next);
  };
  const reset = () => setType(null);
  const close = () => {
    if (!isUpdate) reset();
    setStep(0);
    onOpenChange(false);
  };
  const request = (target: "close" | "provider") => {
    if (type && isDirty) {
      setDiscard(target);
      return;
    }
    if (target === "close") close();
    else reset();
  };
  const conflict = (values: FieldValues, index: number) => {
    const path = values.secretPath as string;
    const env = values.environment as RotationEnvironment;
    const { fields } = FORM_STEPS[index];
    const scoped = resources.filter(
      (entry) => entry.project === project && entry.environment === env.slug && entry.path === path
    );
    if (fields.includes("secretsMapping")) {
      const current = new Set(rotation ? Object.values(rotationSecretsMapping(rotation)) : []);
      const existing = new Set(
        scoped.filter((entry) => entry.kind === "secret").map((entry) => entry.name)
      );
      const seen = new Set<string>();
      for (const [credential, key] of Object.entries(
        values.secretsMapping as Record<string, string>
      )) {
        const field = `secretsMapping.${credential}`;
        if (seen.has(key))
          return { field, message: "Use a different secret name for each credential." };
        if (existing.has(key) && !current.has(key))
          return { field, message: `A secret named "${key}" already exists at "${path}".` };
        seen.add(key);
      }
    }
    if (
      fields.includes("name") &&
      scoped.some(
        (entry) =>
          entry.kind === "rotation" && entry.name === values.name && entry.id !== rotation?.id
      )
    )
      return {
        field: "name",
        message: `A secret rotation named "${values.name}" already exists at "${path}".`
      };
    return undefined;
  };
  const alertManageable = (values: FieldValues) =>
    canManageFailureAlert(
      permission,
      {
        environment: (values.environment as RotationEnvironment | undefined)?.slug,
        secretPath: values.secretPath,
        connectionId: values.connection?.id
      },
      ROTATION_FAILURE_ALERT
    );
  const submit = async (values: FieldValues) => {
    const env = values.environment as RotationEnvironment;
    const withAlert = alertManageable(values) && !failureAlertUnavailable;
    const now = new Date();
    const secretsMapping = values.secretsMapping as Record<string, string>;
    const configured = {
      name: values.name,
      autoRotation: values.isAutoRotationEnabled,
      description: values.description || undefined,
      managedKeys: Object.values(secretsMapping),
      type: values.type,
      rotationInterval: Number(values.rotationInterval),
      rotateAtUtc: values.rotateAtUtc,
      parameters: values.parameters,
      secretsMapping
    };
    if (rotation) {
      const updated = await onUpdate?.({
        ...rotation,
        ...configured,
        updatedAt: now.toISOString(),
        nextRotationAt: values.isAutoRotationEnabled
          ? nextRotationFrom(
              new Date(rotation.lastRotatedAt),
              configured.rotationInterval,
              values.rotateAtUtc
            )
          : undefined
      });
      if (!updated) return;
      if (withAlert) {
        try {
          await saveFailureAlert({
            resourceId: rotation.id,
            projectId: project,
            saved: savedAlert,
            enabled: Boolean(values.isFailureAlertEnabled),
            channels: values.channels ?? [],
            target: ROTATION_FAILURE_ALERT
          });
        } catch (error) {
          failed(`Couldn't update the failure alert for ${values.name}`, error);
          return;
        }
      }
      close();
      return;
    }
    const created = await onCreate?.({
      ...configured,
      kind: "rotation",
      id: `${project}:${env.slug}:${values.secretPath}:rotation:${values.name}`,
      project,
      environment: env.slug,
      path: values.secretPath,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      provider: SECRET_ROTATION_MAP[values.type as SecretRotation].name,
      connection: values.connection.name,
      connectionId: values.connection.id,
      failureAlertChannels: withAlert && values.isFailureAlertEnabled ? values.channels : undefined,
      status: "success",
      lastRotatedAt: now.toISOString(),
      nextRotationAt: values.isAutoRotationEnabled
        ? nextRotationFrom(now, configured.rotationInterval, values.rotateAtUtc)
        : undefined
    });
    if (created) close();
  };
  const formEnvironment = form.watch("environment") as RotationEnvironment | undefined;
  let submitEnvironments = rotationEnvironments.map((entry) => entry.slug);
  if (formEnvironment) submitEnvironments = [formEnvironment.slug];
  if (rotation) submitEnvironments = [rotation.environment];
  const submitBlock = useCreateBlock(
    project,
    ProjectPermissionSub.SecretRotation,
    isUpdate
      ? ProjectPermissionSecretRotationActions.Edit
      : ProjectPermissionSecretRotationActions.Create,
    submitEnvironments,
    rotation?.path ?? secretPath,
    isUpdate ? "edit this rotation" : "create secret rotations here"
  );
  const validateStep = async (index: number) => {
    if (!(await form.trigger(FORM_STEPS[index].fields))) return false;
    const error = conflict(form.getValues(), index);
    if (!error) return true;
    form.setError(error.field, { message: error.message }, { shouldFocus: true });
    return false;
  };
  const alert: AlertProps = {
    canManage: alertManageable(form.getValues()),
    unavailable: failureAlertUnavailable,
    rotationId: rotation?.id,
    alertId: savedAlert?.id
  };
  const formSteps: MultiStepStep[] = type
    ? FORM_STEPS.map((entry, index) => ({
        title: entry.name,
        heading: entry.title,
        validate: index === FORM_STEPS.length - 1 ? undefined : () => validateStep(index),
        disabledReason: index === FORM_STEPS.length - 1 ? submitBlock : undefined,
        content: (
          <RotationStep
            index={index}
            type={type}
            isUpdate={isUpdate}
            project={project}
            environments={rotationEnvironments}
            addedConnections={addedConnections}
            onCreateConnection={(connection) =>
              setAddedConnections([...addedConnections, connection])
            }
            alert={alert}
          />
        )
      }))
    : [];
  const steps: MultiStepStep[] = isUpdate
    ? formSteps
    : [
        {
          title: "Provider",
          summary: type ? SECRET_ROTATION_MAP[type].name : undefined,
          footer: false,
          content: <ProviderSelect onSelect={select} />
        },
        ...formSteps
      ];
  const offset = isUpdate ? 0 : 1;
  return (
    <FormProvider {...form}>
      <MultiStep
        variant="sheet"
        completeVariant="accent"
        layout="aside"
        open={open}
        onCancel={() => {
          closing.current = true;
        }}
        onOpenChange={(next) => {
          closing.current = false;
          if (next) onOpenChange(true);
          else request("close");
        }}
        step={type ? step + offset : 0}
        onStepChange={(next) => {
          if (closing.current) return;
          if (next < offset) request("provider");
          else setStep(next - offset);
        }}
        media={type ? <ProviderLogo type={type} /> : undefined}
        title={
          type ? `${SECRET_ROTATION_MAP[type].name} secret rotation` : "Choose a rotation provider"
        }
        badges={
          type ? (
            <DocumentationLink
              href={docsHref(type)}
              subject={`${SECRET_ROTATION_MAP[type].name} secret rotation`}
            />
          ) : undefined
        }
        footerStart={isDirty ? <SmallText muted>Unsaved changes</SmallText> : undefined}
        completeLabel={`${isUpdate ? "Update" : "Create"} secret rotation`}
        onComplete={async () => {
          await form.handleSubmit(submit)();
          return false;
        }}
        steps={steps}
      />
      <DiscardChangesAlertDialog
        open={discard !== null}
        onOpenChange={(next) => !next && setDiscard(null)}
        title={isUpdate ? "Discard changes?" : "Discard Secret Rotation Setup?"}
        description={
          isUpdate
            ? "Your unsaved changes to this secret rotation will be lost."
            : "Your progress configuring this secret rotation will be lost."
        }
        onDiscard={() => {
          if (discard === "close") close();
          else reset();
          setDiscard(null);
        }}
      />
    </FormProvider>
  );
}
