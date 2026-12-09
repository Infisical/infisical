import { useEffect, useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Media, Tile } from "@infisical/cipher/ui/item";
import { Grid, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { Loader } from "@infisical/cipher/ui/loader";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { Switch } from "@infisical/cipher/ui/switch";
import { SmallText } from "@infisical/cipher/ui/text";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { z } from "zod";

import {
  ProjectPermissionSecretScanningDataSourceActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { APP_CONNECTION_MAP } from "@app/helpers/appConnections";
import {
  RESOURCE_DESCRIPTION_HELPER,
  SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP,
  SECRET_SCANNING_DATA_SOURCE_MAP
} from "@app/helpers/secretScanningV2";
import {
  ALERT_CHANNEL_TYPE_LABELS,
  ALERT_EVENT_TYPE_DESCRIPTIONS,
  AlertChannelType,
  AlertEventType,
  AlertPrincipalType,
  AlertResourceType,
  channelFormSchema
} from "@app/hooks/api/alerts/types";
import { toChannelInput } from "@app/hooks/api/alerts/utils";
import { ProjectType } from "@app/hooks/api/projects/types";
import { SecretScanningDataSource } from "@app/hooks/api/secretScanningV2/enums";
import type { TCreateSecretScanningDataSourceDTO } from "@app/hooks/api/secretScanningV2/types";
import { GitLabDataSourceScope } from "@app/hooks/api/secretScanningV2/types/gitlab-data-source";
import { slugSchema } from "@app/lib/schemas";
import { ProviderIcon } from "@app/pages/v4/components/provider-icon";
import { ProviderLabel } from "@app/pages/v4/components/provider-label";

import { useDebounced } from "../../access/org/use-debounced";
import { useProjectPermission } from "../../access/permissions";
import { duplicateNameMessage, readableFailure, toast } from "../../access/toast";
import { ChannelsStep } from "../../cert-manager/SettingsPage/alert-channels";
import { useAlertMembers } from "../../cert-manager/SettingsPage/alert-members";
import {
  buildNextChannel,
  type TDraftChannel,
  type TFieldErrors,
  toDraftChannel,
  validateChannels
} from "../../cert-manager/SettingsPage/alert-model";
import { useConnectionCreateAction } from "../../components/connection-create-action";
import { useAlertGroups } from "../../components/resource-alerts";
import { useMultiStepClose } from "../../components/use-multi-step-close";
import { useV4Adapter } from "../../data/adapters";
import { orgHref } from "../../links";

type Draft = {
  type: SecretScanningDataSource;
  connection?: { id: string; name: string };
  workspaceSlug: string;
  group?: { id: number; name: string };
  isHistoricalScanEnabled: boolean;
  isScanNewCommitsEnabled: boolean;
  isScanMergeCommitsEnabled: boolean;
  isDiscoveryEnabled: boolean;
  name: string;
  description: string;
};

type Errors = Partial<Record<"connection" | "workspaceSlug" | "name" | "description", string>>;

const initialDraft = (type: SecretScanningDataSource): Draft => ({
  type,
  workspaceSlug: "",
  isHistoricalScanEnabled: true,
  isScanNewCommitsEnabled: true,
  isScanMergeCommitsEnabled: true,
  isDiscoveryEnabled: type !== SecretScanningDataSource.GitLab,
  name: "",
  description: ""
});

const ALL_PROJECTS = "all";
const DRAFT_STORAGE_KEY = "v4-secret-scanning-data-source-draft";

const nameSchema = slugSchema({ field: "Name" });
const descriptionSchema = z.string().trim().max(256, "Cannot exceed 256 characters");

const draftSchema = z
  .object({
    type: z.nativeEnum(SecretScanningDataSource),
    connection: z.object({ id: z.string(), name: z.string() }).optional(),
    workspaceSlug: z.string(),
    group: z.object({ id: z.number(), name: z.string() }).optional(),
    isHistoricalScanEnabled: z.boolean(),
    isScanNewCommitsEnabled: z.boolean(),
    isScanMergeCommitsEnabled: z.boolean().default(true),
    isDiscoveryEnabled: z.boolean(),
    name: z.string(),
    description: z.string()
  })
  .superRefine((draft, ctx) => {
    const fail = (path: keyof Draft, message?: string) =>
      message && ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    if (!draft.connection) fail("connection", "Select a connection");
    if (draft.type === SecretScanningDataSource.Bitbucket && !draft.workspaceSlug)
      fail("workspaceSlug", "Select a workspace");
    fail("name", nameSchema.safeParse(draft.name).error?.issues[0]?.message);
    fail("description", descriptionSchema.safeParse(draft.description).error?.issues[0]?.message);
  });

const isDraftDirty = (draft: Draft, base: Draft) =>
  (Object.keys({ ...base, ...draft }) as (keyof Draft)[]).some(
    (key) => JSON.stringify(draft[key]) !== JSON.stringify(base[key])
  );

const supportsDiscovery = (draft: Draft) =>
  draft.type !== SecretScanningDataSource.GitLab || Boolean(draft.group);

const configOf = (draft: Draft) => {
  const shared = { isScanMergeCommitsEnabled: draft.isScanMergeCommitsEnabled };
  if (draft.type === SecretScanningDataSource.Bitbucket)
    return { ...shared, workspaceSlug: draft.workspaceSlug };
  if (draft.type === SecretScanningDataSource.GitLab)
    return draft.group
      ? {
          ...shared,
          scope: GitLabDataSourceScope.Group,
          groupId: draft.group.id,
          groupName: draft.group.name
        }
      : { ...shared, scope: GitLabDataSourceScope.Account };
  return shared;
};

const ConnectionFields = ({
  orgId,
  projectId,
  draft,
  errors,
  onChange,
  onRedirect
}: {
  orgId: string;
  projectId: string;
  draft: Draft;
  errors: Errors;
  onChange: (changes: Partial<Draft>) => void;
  onRedirect: () => void;
}) => {
  const scanning = useV4Adapter("secretScanning");
  const app = SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP[draft.type];
  const appName = APP_CONNECTION_MAP[app].name;
  const [search, setSearch] = useState("");
  const debounced = useDebounced(search.trim());
  const connectionId = draft.connection?.id ?? "";
  const { data: available = [], isPending } = scanning.useAvailableConnections(app, projectId);
  const connections =
    draft.connection && !available.some((entry) => entry.id === draft.connection?.id)
      ? [...available, draft.connection]
      : available;
  const create = useConnectionCreateAction(projectId, {
    app,
    projectType: ProjectType.SecretScanning,
    redirect: {
      returnTo: orgHref(orgId, "/secret-scanning/data-sources"),
      beforeRedirect: onRedirect
    },
    onCreated: (connection) => {
      setSearch("");
      onChange({
        connection: { id: connection.id, name: connection.name },
        workspaceSlug: "",
        group: undefined,
        ...(draft.type === SecretScanningDataSource.GitLab && { isDiscoveryEnabled: false })
      });
    }
  });
  const workspaces = scanning.useBitbucketWorkspaces(
    draft.type === SecretScanningDataSource.Bitbucket ? connectionId : "",
    debounced || undefined
  );
  const groups = scanning.useGitLabGroups(
    draft.type === SecretScanningDataSource.GitLab ? connectionId : "",
    debounced || undefined
  );
  const groupOptions = [
    { value: ALL_PROJECTS, label: "All accessible projects" },
    ...(draft.group && !groups.data?.some((group) => Number(group.id) === draft.group?.id)
      ? [{ value: String(draft.group.id), label: draft.group.name }]
      : []),
    ...(groups.data ?? []).map((group) => ({ value: group.id, label: group.fullPath }))
  ];

  return (
    <Stack gap={16}>
      <Field label={`${appName} connection`} error={errors.connection} wide>
        <Combobox
          label={`${appName} connection`}
          value={connectionId}
          loading={isPending}
          options={connections.map((connection) => ({
            value: connection.id,
            label: connection.name
          }))}
          placeholder="Select connection..."
          emptyText={`No ${appName} connections yet.`}
          invalid={Boolean(errors.connection)}
          footer={create.footer}
          onValueChange={(id) => {
            if (id === connectionId) return;
            const connection = connections.find((entry) => entry.id === id);
            if (!connection) return;
            setSearch("");
            onChange({
              connection: { id: connection.id, name: connection.name },
              workspaceSlug: "",
              group: undefined,
              ...(draft.type === SecretScanningDataSource.GitLab && { isDiscoveryEnabled: false })
            });
          }}
        />
      </Field>
      {draft.type === SecretScanningDataSource.Bitbucket && (
        <Field label="Workspace" error={errors.workspaceSlug} wide>
          <Combobox
            label="Workspace"
            value={draft.workspaceSlug}
            loading={Boolean(connectionId) && workspaces.isPending}
            disabled={!connectionId}
            options={(workspaces.data ?? []).map(({ slug }) => ({ value: slug, label: slug }))}
            onSearch={setSearch}
            placeholder="Select a workspace..."
            emptyText="No workspaces found."
            invalid={Boolean(errors.workspaceSlug)}
            onValueChange={(workspaceSlug) => onChange({ workspaceSlug })}
          />
        </Field>
      )}
      {draft.type === SecretScanningDataSource.GitLab && (
        <Field
          label="Group"
          optional
          description="Leave empty to cover every project the connection can read. Select a group to also discover projects added to it later."
          wide
        >
          <Combobox
            label="Group"
            value={draft.group ? String(draft.group.id) : ALL_PROJECTS}
            loading={Boolean(connectionId) && groups.isPending}
            disabled={!connectionId}
            options={groupOptions}
            onSearch={setSearch}
            placeholder="All accessible projects"
            emptyText="No groups found."
            onValueChange={(value) => {
              const group =
                value === ALL_PROJECTS
                  ? undefined
                  : groupOptions.find((option) => option.value === value);
              onChange({
                group: group && { id: Number(group.value), name: group.label },
                isDiscoveryEnabled: Boolean(group)
              });
            }}
          />
        </Field>
      )}
      {create.sheet}
    </Stack>
  );
};

const DATA_SOURCE_ALERTS = [
  { eventType: AlertEventType.SecretScanningSecretsDetected, label: "Secrets detected" },
  { eventType: AlertEventType.SecretScanningScanFailed, label: "Scan failed" }
] as const;

type TAlertDrafts = Record<
  (typeof DATA_SOURCE_ALERTS)[number]["eventType"],
  { enabled: boolean; channels: TDraftChannel[] }
>;

const defaultAlerts = (projectId: string): TAlertDrafts => {
  const projectAdmins = () => [
    toDraftChannel({
      ...buildNextChannel([], AlertChannelType.Email),
      recipients: [{ principalType: AlertPrincipalType.ProjectAdmins, principalId: projectId }]
    })
  ];
  return {
    [AlertEventType.SecretScanningSecretsDetected]: { enabled: true, channels: projectAdmins() },
    [AlertEventType.SecretScanningScanFailed]: { enabled: true, channels: projectAdmins() }
  };
};

const alertSummary = ({ enabled, channels }: TAlertDrafts[keyof TAlertDrafts]) =>
  enabled
    ? [...new Set(channels.map(({ channelType }) => ALERT_CHANNEL_TYPE_LABELS[channelType]))].join(
        ", "
      )
    : "Off";

export const AddDataSourceSheet = ({
  orgId,
  projectId,
  open,
  onOpenChange
}: {
  orgId: string;
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) => {
  const scanning = useV4Adapter("secretScanning");
  const navigate = useNavigate();
  const draftKey = `${DRAFT_STORAGE_KEY}:${orgId}:${projectId}`;
  const { connectionId, connectionName } = useSearch({ strict: false }) as {
    connectionId?: string;
    connectionName?: string;
  };
  const { data: options, isPending: optionsPending } = scanning.useDataSourceOptions();
  const create = scanning.useCreateDataSource();
  const { permission } = useProjectPermission(projectId);
  const canChooseAlerts = permission.can(
    ProjectPermissionSecretScanningDataSourceActions.Edit,
    ProjectPermissionSub.SecretScanningDataSources
  );
  const members = useAlertMembers(projectId);
  const groupOptions = useAlertGroups(projectId);
  const [alerts, setAlerts] = useState(() => defaultAlerts(projectId));
  const [alertsDirty, setAlertsDirty] = useState(false);
  const [alertErrors, setAlertErrors] = useState<Partial<Record<AlertEventType, TFieldErrors>>>({});
  const [baseType, setBaseType] = useState(SecretScanningDataSource.GitHub);
  const [draft, setDraft] = useState(() => initialDraft(SecretScanningDataSource.GitHub));
  const [fieldErrors, setFieldErrors] = useState<Errors>({});
  const [step, setStep] = useState(0);
  const completed = useRef(false);

  const { name: platform } = SECRET_SCANNING_DATA_SOURCE_MAP[draft.type];
  const resource = RESOURCE_DESCRIPTION_HELPER[draft.type];
  const discovery = supportsDiscovery(draft);

  const change = (changes: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...changes }));
    setFieldErrors((current) => {
      const next = { ...current };
      Object.keys(changes).forEach((key) => delete next[key as keyof Errors]);
      return next;
    });
  };

  const validate = (keys: (keyof Errors)[]) => {
    const issues = draftSchema.safeParse(draft).error?.flatten().fieldErrors ?? {};
    const found = Object.fromEntries(
      keys.flatMap((key) => (issues[key]?.[0] ? [[key, issues[key][0]]] : []))
    ) as Errors;
    setFieldErrors((current) => {
      const next = { ...current, ...found };
      keys.forEach((key) => {
        if (!found[key]) delete next[key];
      });
      return next;
    });
    return !Object.keys(found).length;
  };

  const changeAlert = (
    eventType: keyof TAlertDrafts,
    patch: Partial<TAlertDrafts[keyof TAlertDrafts]>
  ) => {
    setAlerts((current) => ({ ...current, [eventType]: { ...current[eventType], ...patch } }));
    setAlertsDirty(true);
  };

  const close = () => {
    sessionStorage.removeItem(draftKey);
    setBaseType(SecretScanningDataSource.GitHub);
    setDraft(initialDraft(SecretScanningDataSource.GitHub));
    setFieldErrors({});
    setAlerts(defaultAlerts(projectId));
    setAlertsDirty(false);
    setAlertErrors({});
    setStep(0);
    onOpenChange(false);
  };

  useEffect(() => {
    const returned = Boolean(connectionId && connectionName);
    if (returned) navigate({ to: ".", search: {}, replace: true });
    const stored = sessionStorage.getItem(draftKey);
    sessionStorage.removeItem(draftKey);
    if (!stored) return;
    let saved: Draft;
    try {
      const parsed = JSON.parse(stored) as {
        draft: Draft;
        alerts: TAlertDrafts;
        alertsDirty: boolean;
      };
      saved = parsed.draft;
      setAlerts(parsed.alerts);
      setAlertsDirty(parsed.alertsDirty);
    } catch {
      return;
    }
    setBaseType(saved.type);
    setFieldErrors({});
    setDraft({
      ...initialDraft(saved.type),
      ...saved,
      ...(returned && {
        connection: { id: connectionId as string, name: connectionName as string },
        workspaceSlug: "",
        group: undefined,
        ...(saved.type === SecretScanningDataSource.GitLab && { isDiscoveryEnabled: false })
      })
    });
    setStep(1);
    onOpenChange(true);
  }, [connectionId, connectionName]);

  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: isDraftDirty(draft, initialDraft(baseType)) || alertsDirty,
    onDiscard: close
  });

  const stepClose = useMultiStepClose();

  return (
    <>
      <MultiStep
        onCancel={stepClose.onCancel}
        variant="sheet"
        completeVariant="accent"
        size="lg"
        title="Add data source"
        open={open}
        step={step}
        onStepChange={stepClose.step(setStep)}
        onOpenChange={stepClose.open((next) => {
          if (next) {
            onOpenChange(true);
            return;
          }
          if (completed.current) {
            completed.current = false;
            close();
            return;
          }
          requestDiscard();
        })}
        completeLabel="Add data source"
        onComplete={async () => {
          try {
            await create.mutateAsync({
              type: draft.type,
              projectId,
              name: draft.name.trim(),
              description: draft.description.trim() || null,
              connectionId: draft.connection?.id,
              config: configOf(draft),
              isHistoricalScanEnabled: draft.isHistoricalScanEnabled,
              isScanNewCommitsEnabled: draft.isScanNewCommitsEnabled,
              isDiscoveryEnabled: draft.isDiscoveryEnabled && discovery,
              ...(canChooseAlerts && {
                alerts: DATA_SOURCE_ALERTS.filter(({ eventType }) => alerts[eventType].enabled).map(
                  ({ eventType }) => ({
                    eventType,
                    channels: alerts[eventType].channels.map((channel) =>
                      toChannelInput(channelFormSchema.parse(channel))
                    )
                  })
                )
              })
            } as TCreateSecretScanningDataSourceDTO);
          } catch (error) {
            const duplicate = duplicateNameMessage(error, draft.name.trim());
            if (duplicate) return { fields: { name: duplicate } };
            return readableFailure("Could not add the data source.")(error);
          }
          toast({ tone: "ok", title: `Added ${platform} data source ${draft.name.trim()}` });
          completed.current = true;
          return true;
        }}
        steps={[
          {
            title: "Platform",
            summary: platform,
            render: ({ next }) =>
              optionsPending ? (
                <Loader label="Loading platforms" />
              ) : (
                <Grid min="tile" gap={12}>
                  {options?.map(({ type }) => {
                    const { name, image } = SECRET_SCANNING_DATA_SOURCE_MAP[type];
                    return (
                      <Tile
                        key={type}
                        layout="stacked"
                        title={name}
                        eyebrow="Version Control"
                        media={
                          <Media>
                            <ProviderIcon icon={image} alt="" size="md" />
                          </Media>
                        }
                        selected={draft.type === type}
                        onClick={() => {
                          if (type !== draft.type) {
                            const defaults = initialDraft(type);
                            change({
                              type,
                              connection: undefined,
                              workspaceSlug: defaults.workspaceSlug,
                              group: undefined,
                              isHistoricalScanEnabled: defaults.isHistoricalScanEnabled,
                              isScanNewCommitsEnabled: defaults.isScanNewCommitsEnabled,
                              isDiscoveryEnabled: defaults.isDiscoveryEnabled
                            });
                          }
                          next();
                        }}
                      />
                    );
                  })}
                </Grid>
              )
          },
          {
            title: "Connection",
            summary: draft.connection?.name,
            description:
              "The connection and scope can't be changed after the data source is added.",
            validate: () => validate(["connection", "workspaceSlug"]),
            content: (
              <ConnectionFields
                orgId={orgId}
                projectId={projectId}
                draft={draft}
                errors={fieldErrors}
                onChange={change}
                onRedirect={() =>
                  sessionStorage.setItem(draftKey, JSON.stringify({ draft, alerts, alertsDirty }))
                }
              />
            )
          },
          {
            title: "Scanning",
            content: (
              <Stack gap={16}>
                <Switch
                  layout="row"
                  label="Historical scan"
                  description={`Scan existing history when ${resource.pluralNoun} are added.`}
                  checked={draft.isHistoricalScanEnabled}
                  onCheckedChange={(isHistoricalScanEnabled) => change({ isHistoricalScanEnabled })}
                />
                <Switch
                  layout="row"
                  label="Auto-scan"
                  description={`Scan ${resource.pluralNoun} when a ${resource.verb} occurs.`}
                  checked={draft.isScanNewCommitsEnabled}
                  onCheckedChange={(isScanNewCommitsEnabled) => change({ isScanNewCommitsEnabled })}
                />
                <Switch
                  layout="row"
                  label="Scan merge commits"
                  description="Scan the changes merge commits bring in. If this is off, changes made while resolving a merge conflict aren't scanned."
                  checked={draft.isScanNewCommitsEnabled && draft.isScanMergeCommitsEnabled}
                  disabledReason={
                    draft.isScanNewCommitsEnabled
                      ? undefined
                      : "Turn on Auto-scan to scan merge commits."
                  }
                  onCheckedChange={(isScanMergeCommitsEnabled) =>
                    change({ isScanMergeCommitsEnabled })
                  }
                />
                <Switch
                  layout="row"
                  label={`Discover new ${resource.pluralNoun}`}
                  description={`Add every ${resource.singularNoun} the connection can access, including ones created later.`}
                  checked={draft.isDiscoveryEnabled && discovery}
                  disabledReason={
                    discovery
                      ? undefined
                      : "Select a group to enable this. GitLab only reports new projects through group webhooks."
                  }
                  onCheckedChange={(isDiscoveryEnabled) => change({ isDiscoveryEnabled })}
                />
              </Stack>
            )
          },
          {
            title: "Details",
            summary: draft.name || undefined,
            validate: () => validate(["name", "description"]),
            content: (
              <Stack gap={16}>
                <Field
                  label="Name"
                  name="name"
                  description="Lowercase letters, numbers and dashes."
                  error={fieldErrors.name}
                  wide
                >
                  <Input
                    value={draft.name}
                    invalid={Boolean(fieldErrors.name)}
                    placeholder="acme-corp"
                    autoComplete="off"
                    onChange={(event) => change({ name: event.target.value })}
                  />
                </Field>
                <Field label="Description" optional error={fieldErrors.description} wide>
                  <Textarea
                    rows={3}
                    value={draft.description}
                    aria-invalid={Boolean(fieldErrors.description) || undefined}
                    onChange={(event) => change({ description: event.target.value })}
                  />
                </Field>
              </Stack>
            )
          },
          {
            title: "Alerts",
            validate: () => {
              if (!canChooseAlerts) return true;
              const next = Object.fromEntries(
                DATA_SOURCE_ALERTS.filter(({ eventType }) => alerts[eventType].enabled).map(
                  ({ eventType }) => [eventType, validateChannels(alerts[eventType].channels)]
                )
              );
              setAlertErrors(next);
              const empty = DATA_SOURCE_ALERTS.find(
                ({ eventType }) => alerts[eventType].enabled && !alerts[eventType].channels.length
              );
              if (empty)
                return {
                  message: `Add a channel to the ${empty.label.toLowerCase()} alert, or turn it off.`
                };
              return Object.values(next).every((found) => !Object.keys(found).length);
            },
            content: canChooseAlerts ? (
              <Stack gap={24}>
                {DATA_SOURCE_ALERTS.map(({ eventType, label }) => (
                  <Stack key={eventType} gap={16}>
                    <Switch
                      layout="row"
                      label={label}
                      description={ALERT_EVENT_TYPE_DESCRIPTIONS[eventType]}
                      checked={alerts[eventType].enabled}
                      onCheckedChange={(enabled) => changeAlert(eventType, { enabled })}
                    />
                    {alerts[eventType].enabled && (
                      <ChannelsStep
                        channels={alerts[eventType].channels}
                        errors={alertErrors[eventType] ?? {}}
                        onChange={(channels) => changeAlert(eventType, { channels })}
                        onErrorsChange={(channelErrors) =>
                          setAlertErrors((current) => ({ ...current, [eventType]: channelErrors }))
                        }
                        projectId={projectId}
                        members={members}
                        groupOptions={groupOptions}
                        projectRecipients
                        allowEmailAddresses={false}
                        hasEnterprise
                        resource={{
                          resourceType: AlertResourceType.SecretScanning,
                          resourceId: null
                        }}
                      />
                    )}
                  </Stack>
                ))}
              </Stack>
            ) : (
              <SmallText muted>
                This data source gets the default alerts, which email Secret Scanning admins when
                secrets are detected and when a scan fails. Choosing other alerts needs permission
                to edit data sources.
              </SmallText>
            )
          },
          {
            title: "Review",
            content: (
              <DataList
                variant="props"
                items={[
                  [
                    "Platform",
                    <ProviderLabel key="platform" kind="secret-scanning" value={draft.type} />
                  ],
                  ["Connection", draft.connection?.name ?? "-"],
                  ...(draft.type === SecretScanningDataSource.Bitbucket
                    ? ([["Workspace", draft.workspaceSlug]] as const)
                    : []),
                  ...(draft.type === SecretScanningDataSource.GitLab
                    ? ([["Group", draft.group?.name ?? "All accessible projects"]] as const)
                    : []),
                  ["Historical scan", draft.isHistoricalScanEnabled ? "On" : "Off"],
                  ["Auto-scan", draft.isScanNewCommitsEnabled ? "On" : "Off"],
                  [
                    "Scan merge commits",
                    draft.isScanNewCommitsEnabled && draft.isScanMergeCommitsEnabled ? "On" : "Off"
                  ],
                  [
                    `Discover new ${resource.pluralNoun}`,
                    draft.isDiscoveryEnabled && discovery ? "On" : "Off"
                  ],
                  ["Name", draft.name],
                  ...(draft.description.trim()
                    ? ([["Description", draft.description.trim()]] as const)
                    : []),
                  ...(canChooseAlerts
                    ? DATA_SOURCE_ALERTS.map(
                        ({ eventType, label }) =>
                          [`${label} alert`, alertSummary(alerts[eventType])] as const
                      )
                    : [])
                ]}
              />
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        description="Your data source setup will be lost."
      />
    </>
  );
};
