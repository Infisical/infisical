import { type HTMLAttributes, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge, Count } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList, type DataListItem } from "@infisical/cipher/ui/list";
import { MiddleTruncate } from "@infisical/cipher/ui/middle-truncate";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { SheetBody } from "@infisical/cipher/ui/sheet";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { StatusText, Text } from "@infisical/cipher/ui/text";
import { format, formatDistanceToNow } from "date-fns";

import {
  getAzureContainerNameError,
  PAM_RECORDING_BACKEND_CONNECTION_APPS
} from "@app/helpers/pamRecordingStorage";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  accountTypeRequiresRecording,
  formatRotationInterval,
  PamHeartbeatStatus,
  PamResourcePermissionActions,
  PamRotationStatus,
  type TPamAccount,
  type TPamAccountDependency,
  type TPamAccountRotation,
  type TPamAccountSettingsOverrides,
  type TPamAccountTemplateDetail,
  type TPamRotationCandidateGroup,
  type TPamAccountTypeMetadata
} from "@app/hooks/api/pam";
import { providerMedia } from "@app/pages/v4/components/provider-label";

import { useOrgId } from "../../access/permissions";
import { errorMessage, failed, saved, toast } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { GatewayPicker } from "../../networking/gateway-picker";
import { SheetSaveFooter } from "../sheet-save";

const relative = (value?: string | null) =>
  value ? formatDistanceToNow(new Date(value), { addSuffix: true }) : "Never";

const HEALTH: Record<
  PamHeartbeatStatus,
  {
    label: string;
    tone: "ok" | "bad" | "warn" | "neutral";
    icon: "check-c" | "alert-c" | "alert" | "clock";
  }
> = {
  [PamHeartbeatStatus.Healthy]: { label: "Healthy", tone: "ok", icon: "check-c" },
  [PamHeartbeatStatus.InvalidCredentials]: { label: "Out of sync", tone: "bad", icon: "alert-c" },
  [PamHeartbeatStatus.CannotCheck]: { label: "Unreachable", tone: "warn", icon: "alert" },
  [PamHeartbeatStatus.Unknown]: { label: "Unchecked", tone: "neutral", icon: "clock" }
};

export const CredentialHealth = ({
  accountId,
  canCheck,
  onBeforeCheck
}: {
  accountId: string;
  canCheck: boolean;
  onBeforeCheck: () => Promise<boolean>;
}) => {
  const pamAccess = useV4Adapter("pamAccess");
  const { data: heartbeat } = pamAccess.useHeartbeat(accountId);
  const check = pamAccess.useCheckHeartbeat();
  const [pending, setPending] = useState(false);
  if (!heartbeat) return null;

  const status = heartbeat.status ?? PamHeartbeatStatus.Unknown;
  const { label, tone, icon } = HEALTH[status] ?? HEALTH[PamHeartbeatStatus.Unknown];
  const healthy = status === PamHeartbeatStatus.Healthy;
  const items: DataListItem[] = [
    ...(!heartbeat.enabled && status !== PamHeartbeatStatus.Unknown
      ? [["Result", "From the last check, before checking was turned off"] as DataListItem]
      : []),
    ["Last checked", relative(heartbeat.lastCheckedAt)],
    ...(healthy ? [] : [["Last healthy", relative(heartbeat.lastHealthyAt)] as DataListItem])
  ];

  const runCheck = async () => {
    setPending(true);
    try {
      if (!(await onBeforeCheck())) return;
      await check.mutateAsync({ accountId });
      saved("Credential check complete");
    } catch (error) {
      failed("Failed to check credential", error);
    } finally {
      setPending(false);
    }
  };

  return (
    <Card
      title="Credential health"
      badges={
        <StatusText tone={tone} icon={icon}>
          {label}
        </StatusText>
      }
      action={
        <Button
          variant="outline"
          loading={pending}
          disabledReason={
            canCheck ? undefined : "You don't have permission to view this account's credentials"
          }
          onClick={runCheck}
        >
          Check now
        </Button>
      }
    >
      <Stack gap={12}>
        <Text muted>
          {heartbeat.enabled
            ? `Checked every ${formatRotationInterval(heartbeat.intervalSeconds)}, from ${heartbeat.templateName}.`
            : `Scheduled checks are off for ${heartbeat.templateName}.`}
        </Text>
        <DataList variant="props" items={items} />
        {!healthy && heartbeat.lastMessage && (
          <Alert tone={status === PamHeartbeatStatus.InvalidCredentials ? "bad" : "warn"}>
            <span style={{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>
              {heartbeat.lastMessage}
            </span>
          </Alert>
        )}
      </Stack>
    </Card>
  );
};

const passwordFormat = (reqs: TPamAccountRotation["passwordRequirements"]) => {
  if (!reqs) return [];
  const badges = [`${reqs.length} chars`];
  if (reqs.required.uppercase > 0) badges.push("A to Z");
  if (reqs.required.lowercase > 0) badges.push("a to z");
  if (reqs.required.digits > 0) badges.push("0 to 9");
  if (reqs.required.symbols > 0) badges.push("Symbols");
  return badges;
};

const DEPENDENCY_TYPES: Record<string, string> = {
  "windows-service": "Windows service",
  "scheduled-task": "Scheduled task",
  "iis-app-pool": "IIS app pool"
};

const DEPENDENCY_FIELDS: Record<string, { key: string; label: string }[]> = {
  "windows-service": [
    { key: "pathName", label: "Binary path" },
    { key: "state", label: "State" }
  ],
  "scheduled-task": [
    { key: "taskPath", label: "Task path" },
    { key: "state", label: "State" }
  ],
  "iis-app-pool": [{ key: "state", label: "State" }]
};

const DependencyStatus = ({ dependency }: { dependency: TPamAccountDependency }) => {
  if (dependency.rotationStatus === PamRotationStatus.Success)
    return (
      <StatusText tone="ok" icon="check-c">
        Rotated
      </StatusText>
    );
  if (dependency.rotationStatus === PamRotationStatus.Failed)
    return (
      <StatusText
        reason={dependency.lastRotationMessage ?? "The last rotation failed"}
        tone="bad"
        icon="alert"
      >
        Failed
      </StatusText>
    );
  return <StatusText icon="clock">Never</StatusText>;
};

const dependencyDetails = (dependency: TPamAccountDependency): DataListItem[] => {
  const data = dependency.data ?? {};
  const read = (key: string) => {
    const value = data[key];
    return value === null || value === undefined || value === "" ? null : String(value);
  };
  const runAs = read("runAsAccount");
  return [
    ...(runAs
      ? [["Runs as", <MiddleTruncate key="runAs" text={runAs} mono />] as DataListItem]
      : []),
    ...(DEPENDENCY_FIELDS[dependency.type] ?? []).flatMap(({ key, label }): DataListItem[] => {
      const value = read(key);
      return value ? [[label, <MiddleTruncate key={key} text={value} mono />]] : [];
    }),
    [
      "Last rotation",
      dependency.lastRotatedAt
        ? format(new Date(dependency.lastRotatedAt), "MMM d, yyyy h:mm a")
        : "Never"
    ],
    ...(dependency.rotationStatus === PamRotationStatus.Failed && dependency.lastRotationMessage
      ? [["Error", dependency.lastRotationMessage] as DataListItem]
      : [])
  ];
};

const Dependencies = ({ accountId }: { accountId: string }) => {
  const { data: dependencies = [] } = useV4Adapter("pamAccess").useDependencies(accountId);
  const [expanded, setExpanded] = useState<string | null>(null);
  if (!dependencies.length) return null;
  const machines = new Set(dependencies.map(({ machine }) => machine)).size;
  const columns: DataTableColumn<TPamAccountDependency>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      text: (dependency) => dependency.name,
      render: (dependency) => <MiddleTruncate text={dependency.name} />
    },
    {
      id: "type",
      header: "Type",
      width: 160,
      render: (dependency) => (
        <Badge tone="outline">{DEPENDENCY_TYPES[dependency.type] ?? dependency.type}</Badge>
      )
    },
    {
      id: "machine",
      header: "Machine",
      width: 200,
      render: (dependency) => <MiddleTruncate text={dependency.machine} mono />
    },
    {
      id: "status",
      header: "Rotation status",
      width: 140,
      render: (dependency) => <DependencyStatus dependency={dependency} />
    }
  ];
  const open = dependencies.find(({ id }) => id === expanded);
  return (
    <Card
      variant="framed"
      flush
      title="Dependencies"
      badges={<Count tone="hue">{dependencies.length}</Count>}
      hint={`Rotating this account updates ${dependencies.length} ${dependencies.length === 1 ? "dependency" : "dependencies"} across ${machines} ${machines === 1 ? "machine" : "machines"}.`}
      footer={
        open ? (
          <Stack gap={8}>
            <Text>{open.name}</Text>
            <DataList variant="props" items={dependencyDetails(open)} />
          </Stack>
        ) : undefined
      }
    >
      <DataTable
        label="Dependencies"
        rows={dependencies}
        columns={columns}
        getRowId={(dependency) => dependency.id}
        rowLabel={(dependency) => dependency.name}
        focusedRowId={expanded ?? undefined}
        // v4-check-ignore row-activate -- toggles the dependency editor under the table in place, not a sheet or dialog
        onRowActivate={(dependency) =>
          setExpanded((current) => (current === dependency.id ? null : dependency.id))
        }
      />
    </Card>
  );
};

const NONE = "none";

const rotationAccountOptions = (
  candidates: TPamRotationCandidateGroup[],
  rotation: TPamAccountRotation,
  accountId: string
) => {
  const options = [
    { value: NONE, label: "None (not configured)" },
    ...candidates.flatMap((group) =>
      group.accounts.map((candidate) => ({
        value: candidate.id,
        label: `${candidate.name}${candidate.id === accountId ? " (this account)" : ""}`,
        meta: candidate.host,
        group: group.folderName ?? "Ungrouped"
      }))
    )
  ];
  if (
    rotation.rotationAccountId &&
    !options.some(({ value }) => value === rotation.rotationAccountId)
  )
    options.push({
      value: rotation.rotationAccountId,
      label: rotation.rotationAccountName ?? rotation.rotationAccountId,
      meta: "",
      group: "Current"
    });
  return options;
};

const RotationSummary = ({
  accountId,
  rotation,
  canManage
}: {
  accountId: string;
  rotation: TPamAccountRotation;
  canManage: boolean;
}) => {
  const rotateNow = useV4Adapter("pamAccess").useRotateNow();
  const [rotating, setRotating] = useState(false);
  const badges = passwordFormat(rotation.passwordRequirements);
  const runRotate = async () => {
    setRotating(true);
    try {
      await rotateNow.mutateAsync({ accountId });
      saved("Credential rotated");
    } catch (error) {
      failed("Failed to rotate credential", error);
    } finally {
      setRotating(false);
    }
  };

  let rotateReason: string | undefined;
  if (!canManage) rotateReason = "You don't have permission to rotate this account";
  else if (!rotation.isReady) rotateReason = "Set a rotation account first";

  return (
    <Card
      title="Rotation"
      badges={
        <StatusText tone={rotation.enabled ? "ok" : "neutral"} icon="sync">
          {rotation.enabled ? "Automatic" : "On demand"}
        </StatusText>
      }
      action={
        <Button
          variant="outline"
          icon="sync"
          loading={rotating}
          disabledReason={rotateReason}
          onClick={runRotate}
        >
          Rotate now
        </Button>
      }
    >
      <Stack gap={12}>
        <DataList
          variant="props"
          items={[
            [
              "Schedule",
              rotation.enabled ? formatRotationInterval(rotation.intervalSeconds) : "On demand only"
            ],
            [
              "Password format",
              badges.length ? (
                <Inline key="format" gap={4}>
                  {badges.map((badge) => (
                    <Badge key={badge} tone="outline">
                      {badge}
                    </Badge>
                  ))}
                </Inline>
              ) : (
                "Default"
              )
            ],
            [
              "Last rotated",
              rotation.lastRotatedAt
                ? format(new Date(rotation.lastRotatedAt), "MMMM do, yyyy")
                : "Never"
            ]
          ]}
        />
        {rotation.rotationStatus === PamRotationStatus.Failed && rotation.lastRotationError && (
          <Alert tone="bad" title="Last rotation failed">
            <span style={{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>
              {rotation.lastRotationError}
            </span>
          </Alert>
        )}
      </Stack>
    </Card>
  );
};

export const RotationPanel = ({
  accountId,
  metadata,
  panel,
  onDirtyChange
}: {
  accountId: string;
  metadata?: TPamAccountTypeMetadata;
  panel: HTMLAttributes<HTMLDivElement>;
  onDirtyChange: (dirty: boolean) => void;
}) => {
  const pam = useV4Adapter("pam");
  const pamAccess = useV4Adapter("pamAccess");
  const { data: rotation, error: rotationError } = pamAccess.useRotation(accountId);
  const { data: candidates = [] } = pamAccess.useRotationCandidates(accountId);
  const { can } = pam.useAccountActions(accountId);
  const canManage = can(PamResourcePermissionActions.ManageRotation);
  const updateRotation = pamAccess.useUpdateRotation();
  let rotationAccountBlock: string | undefined;
  if (!canManage) rotationAccountBlock = "You don't have permission to manage rotation";
  else if (updateRotation.isPending) rotationAccountBlock = "Wait for the change to save";
  const [draft, setDraftState] = useState<string>();
  const stored = rotation?.rotationAccountId ?? NONE;
  const setDraft = (next?: string) => {
    const value = next === stored ? undefined : next;
    setDraftState(value);
    onDirtyChange(value !== undefined);
  };

  if (!rotation && rotationError)
    return (
      <SheetBody {...panel}>
        <EmptyState
          size="sm"
          icon="alert"
          title="Could not load rotation settings"
          description={errorMessage(rotationError) || "Close the sheet and try again."}
        />
      </SheetBody>
    );
  if (!rotation)
    return (
      <SheetBody {...panel}>
        <Stack gap={12}>
          <Skeleton height={120} />
          <Skeleton height={96} />
        </Stack>
      </SheetBody>
    );

  const saveRotationAccount = async () => {
    if (draft === undefined) return;
    try {
      await updateRotation.mutateAsync({
        accountId,
        rotationAccountId: draft === NONE ? null : draft
      });
      saved("Rotation account updated");
      setDraft();
    } catch (error) {
      failed("Failed to update the rotation account", error);
    }
  };

  const options = rotationAccountOptions(candidates, rotation, accountId);

  return (
    <>
      <SheetBody {...panel}>
        <Stack gap={16}>
          <RotationSummary accountId={accountId} rotation={rotation} canManage={canManage} />
          {rotation.sharedIdentity.length > 0 && (
            <Alert tone="warn" title="Shared identity">
              <Stack gap={4}>
                <span>
                  Rotating this account changes a credential these accounts also store. They
                  aren&apos;t updated automatically and need their credentials refreshed.
                </span>
                {rotation.sharedIdentity.map((ref) => (
                  <span key={ref.id}>
                    {ref.discoverySources.length
                      ? `${ref.name}, credential for discovery ${ref.discoverySources.length > 1 ? "sources" : "source"} ${ref.discoverySources.join(", ")}`
                      : ref.name}
                  </span>
                ))}
              </Stack>
            </Alert>
          )}
          <SettingsCard title="Rotation account">
            <Field
              label="Rotation account"
              description="The privileged account used to rotate this password. Pick this account to rotate its own password."
            >
              <Combobox
                label="Rotation account"
                value={draft ?? stored}
                options={options}
                disabledReason={rotationAccountBlock}
                onValueChange={(next) => setDraft(next)}
              />
            </Field>
          </SettingsCard>
          {metadata?.supportsDependencies && <Dependencies accountId={accountId} />}
          {!rotation.isReady && (
            <Alert tone="warn" title="Not rotating yet">
              This account won&apos;t rotate until a rotation account is set.
            </Alert>
          )}
        </Stack>
      </SheetBody>
      {canManage && (
        <SheetSaveFooter
          dirty={draft !== undefined}
          pending={updateRotation.isPending}
          onDiscard={() => setDraft()}
          onSave={saveRotationAccount}
        />
      )}
    </>
  );
};

type RecordingDraft = {
  connectionId: string | null;
  bucket: string;
  region: string;
  keyPrefix: string;
};

const recordingOf = (account: TPamAccount, isAzure: boolean): RecordingDraft => {
  if (isAzure) {
    const azure = account.settingsOverrides?.recordingAzureBlobConfig;
    return {
      connectionId: account.recordingConnectionId,
      bucket: azure?.container ?? "",
      region: "",
      keyPrefix: azure?.keyPrefix ?? ""
    };
  }
  const s3 = account.settingsOverrides?.recordingS3Config;
  return {
    connectionId: account.recordingConnectionId,
    bucket: s3?.bucket ?? "",
    region: s3?.region ?? "",
    keyPrefix: s3?.keyPrefix ?? ""
  };
};

const isAzureTemplate = (template?: TPamAccountTemplateDetail) =>
  (template?.settings as { recordingStorageBackend?: string } | undefined)
    ?.recordingStorageBackend === "azure-blob";

const containerError = (recording: RecordingDraft, isAzure: boolean) => {
  const container = recording.bucket.trim();
  return isAzure && container ? (getAzureContainerNameError(container) ?? undefined) : undefined;
};

const probeCors = async (url: string) => {
  try {
    await fetch(url, { mode: "cors" });
  } catch {
    toast({
      tone: "bad",
      title: "Bucket CORS not configured",
      description: "Session playback needs the bucket to allow GET requests from this origin.",
      action: {
        label: "CORS setup docs",
        onClick: () =>
          window.open(
            "https://infisical.com/docs/documentation/platform/pam/recording-storage",
            "_blank",
            "noopener,noreferrer"
          )
      }
    });
  }
};

type GatewayDraft = { gatewayId: string | null; gatewayPoolId: string | null };
type OverridesDraft = { gateway: GatewayDraft; recording: RecordingDraft };

const gatewayOf = (account: TPamAccount): GatewayDraft => ({
  gatewayId: account.gatewayId ?? null,
  gatewayPoolId: account.gatewayPoolId ?? null
});

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const GatewayOverride = ({
  account,
  value,
  onChange
}: {
  account: TPamAccount;
  value: GatewayDraft;
  onChange: (next: GatewayDraft) => void;
}) => {
  const pam = useV4Adapter("pam");
  const networking = useV4Adapter("networking");
  const { data: template } = pam.useTemplate(account.templateId);
  const { data: gateways = [] } = networking.useGateways();
  const { data: pools = [] } = networking.usePools();
  const [picking, setPicking] = useState(false);
  const overriding = Boolean(value.gatewayId || value.gatewayPoolId) || picking;
  const labelOf = (gatewayId?: string | null, poolId?: string | null) => {
    if (poolId) return pools.find(({ id }) => id === poolId)?.name ?? "Gateway pool";
    if (gatewayId) return gateways.find(({ id }) => id === gatewayId)?.name ?? "Gateway";
    return "No gateway";
  };
  const inherited = labelOf(template?.gatewayId, template?.gatewayPoolId);

  return (
    <SettingsCard
      title="Gateway"
      description={
        overriding
          ? `Overrides the template default, ${inherited}.`
          : `Inherited from ${account.templateName}: ${inherited}`
      }
      action={
        overriding ? (
          <Button
            variant="ghost"
            onClick={() => {
              setPicking(false);
              onChange({ gatewayId: null, gatewayPoolId: null });
            }}
          >
            Remove override
          </Button>
        ) : (
          <Button variant="outline" icon="pencil" onClick={() => setPicking(true)}>
            Override
          </Button>
        )
      }
    >
      {overriding && (
        <Field label="Gateway">
          <GatewayPicker
            label="Gateway"
            required
            value={value}
            onChange={(next) => {
              setPicking(false);
              onChange(next);
            }}
          />
        </Field>
      )}
    </SettingsCard>
  );
};

const RecordingOverride = ({
  account,
  values,
  isAzure,
  error,
  onChange
}: {
  account: TPamAccount;
  values: RecordingDraft;
  isAzure: boolean;
  error?: string;
  onChange: (next: RecordingDraft) => void;
}) => {
  const orgId = useOrgId();
  const pam = useV4Adapter("pam");
  const { data: projectId = "" } = useV4Adapter("access").usePamProjectId(orgId);
  const { data: connections = [] } = pam.useRecordingConnections(projectId);
  const { data: template } = pam.useTemplate(account.templateId);
  const [picking, setPicking] = useState(false);
  const hasOverride = Boolean(values.connectionId || values.bucket || values.region);
  const overriding = hasOverride || picking;
  const edit = (patch: Partial<RecordingDraft>) => onChange({ ...values, ...patch });
  const connectionApp = connections.find(
    ({ id }) => id === (values.connectionId ?? template?.recordingConnectionId)
  )?.app;
  const hidesRegion = isAzure || connectionApp === AppConnection.S3Compatible;
  const storageNoun = isAzure ? "container" : "bucket";
  const apps = PAM_RECORDING_BACKEND_CONNECTION_APPS[isAzure ? "azure-blob" : "aws-s3"];
  const inherited = template?.recordingConnectionId
    ? (connections.find(({ id }) => id === template.recordingConnectionId)?.name ?? "Connection")
    : "None";

  return (
    <SettingsCard
      title="Recording"
      description={
        overriding
          ? "Overrides the template's recording storage for this account."
          : `Inherited from ${account.templateName}: ${inherited}`
      }
      action={
        overriding ? (
          <Button
            variant="ghost"
            onClick={() => {
              setPicking(false);
              onChange({ connectionId: null, bucket: "", region: "", keyPrefix: "" });
            }}
          >
            Remove override
          </Button>
        ) : (
          <Button variant="outline" icon="pencil" onClick={() => setPicking(true)}>
            Override
          </Button>
        )
      }
    >
      {overriding && (
        <Stack gap={16}>
          <Alert tone="warn" title={`Changing ${storageNoun} affects existing recordings`}>
            {`Existing recordings stay in the old ${storageNoun}. Copy them over under the same names to keep playing them back.`}
          </Alert>
          <Field label="Connection">
            <Combobox
              label="Connection"
              value={values.connectionId ?? NONE}
              options={[
                { value: NONE, label: "None" },
                ...connections
                  .filter((connection) => apps.includes(connection.app))
                  .map((connection) => ({
                    value: connection.id,
                    label: connection.name,
                    meta: connection.providerName,
                    media: providerMedia("app-connection", connection.app)
                  }))
              ]}
              onValueChange={(next) => edit({ connectionId: next === NONE ? null : next })}
            />
          </Field>
          <Field label={isAzure ? "Container" : "Bucket"} error={error}>
            <Input
              mono
              placeholder={isAzure ? "pam-recordings" : "my-recordings-bucket"}
              value={values.bucket}
              invalid={Boolean(error)}
              onChange={(event) => edit({ bucket: event.target.value })}
            />
          </Field>
          {!hidesRegion && (
            <Field label="Region">
              <Input
                mono
                width="md"
                placeholder="us-east-1"
                value={values.region}
                onChange={(event) => edit({ region: event.target.value })}
              />
            </Field>
          )}
          <Field label={isAzure ? "Blob name prefix" : "Key prefix"} optional>
            <Input
              mono
              placeholder="recordings/"
              value={values.keyPrefix}
              onChange={(event) => edit({ keyPrefix: event.target.value })}
            />
          </Field>
        </Stack>
      )}
    </SettingsCard>
  );
};

export const OverridesPanel = ({
  account,
  metadata,
  panel,
  onDirtyChange
}: {
  account: TPamAccount;
  metadata?: TPamAccountTypeMetadata;
  panel: HTMLAttributes<HTMLDivElement>;
  onDirtyChange: (dirty: boolean) => void;
}) => {
  const orgId = useOrgId();
  const pam = useV4Adapter("pam");
  const update = pam.useUpdateAccount();
  const { data: projectId = "" } = useV4Adapter("access").usePamProjectId(orgId);
  const { data: connections = [] } = pam.useRecordingConnections(projectId);
  const {
    data: template,
    isPending: templatePending,
    error: templateError
  } = pam.useTemplate(account.templateId);
  const templateLoading = Boolean(account.templateId) && templatePending && !templateError;
  const isAzure = isAzureTemplate(template);
  const stored: OverridesDraft = {
    gateway: gatewayOf(account),
    recording: recordingOf(account, isAzure)
  };
  const [draft, setDraftState] = useState<Partial<OverridesDraft> | null>(null);
  const [formKey, setFormKey] = useState(0);
  const values: OverridesDraft = { ...stored, ...draft };
  const dirty = draft !== null && !same(values, stored);
  const setDraft = (next: Partial<OverridesDraft> | null) => {
    setDraftState(next);
    onDirtyChange(next !== null && !same({ ...stored, ...next }, stored));
  };
  const discard = () => {
    setDraft(null);
    setFormKey((current) => current + 1);
  };
  const showGateway = metadata?.requiresGateway !== false;
  const showRecording = accountTypeRequiresRecording(account.accountType);

  const recordingError = containerError(values.recording, isAzure);

  const save = async () => {
    if (recordingError) return;
    const gatewayChanged = !same(values.gateway, stored.gateway);
    const recordingChanged = !same(values.recording, stored.recording);
    const { connectionId } = values.recording;
    const bucket = values.recording.bucket.trim();
    const region = values.recording.region.trim();
    const keyPrefix = values.recording.keyPrefix.trim();
    const hidesRegion =
      isAzure ||
      connections.find(({ id }) => id === (connectionId ?? template?.recordingConnectionId))
        ?.app === AppConnection.S3Compatible;
    const templateContainer = (
      template?.settings as { recordingAzureBlobConfig?: { container?: string } } | undefined
    )?.recordingAzureBlobConfig?.container;
    let settingsOverrides: TPamAccountSettingsOverrides | null = null;
    if (isAzure && (bucket || keyPrefix))
      settingsOverrides = {
        recordingAzureBlobConfig: {
          container: bucket || templateContainer || "",
          ...(keyPrefix ? { keyPrefix } : {})
        }
      };
    else if (bucket || region)
      settingsOverrides = {
        recordingS3Config: {
          bucket,
          ...(region && !hidesRegion ? { region } : {}),
          ...(keyPrefix ? { keyPrefix } : {})
        }
      };
    try {
      const result = (await update.mutateAsync({
        accountId: account.id,
        accountType: account.accountType,
        ...(gatewayChanged ? values.gateway : {}),
        ...(recordingChanged
          ? {
              recordingConnectionId: connectionId,
              settingsOverrides
            }
          : {})
      })) as { corsProbeUrl?: string | null };
      saved("Overrides updated");
      setDraft(null);
      setFormKey((current) => current + 1);
      if (recordingChanged && result?.corsProbeUrl) await probeCors(result.corsProbeUrl);
    } catch (error) {
      failed("Failed to update overrides", error);
    }
  };

  if (!showGateway && !showRecording)
    return (
      <SheetBody {...panel}>
        <Text muted>No settings available for this account type.</Text>
      </SheetBody>
    );
  return (
    <>
      <SheetBody {...panel}>
        <Stack key={formKey} gap={16}>
          {showGateway && (
            <GatewayOverride
              account={account}
              value={values.gateway}
              onChange={(gateway) => setDraft({ ...draft, gateway })}
            />
          )}
          {showRecording && templateLoading && (
            <SettingsCard title="Recording">
              <Skeleton height={96} />
            </SettingsCard>
          )}
          {showRecording && !templateLoading && Boolean(templateError) && (
            <SettingsCard title="Recording">
              <Alert tone="bad" title="Couldn't load the template">
                {errorMessage(templateError) || "Close the sheet and try again."}
              </Alert>
            </SettingsCard>
          )}
          {showRecording && !templateLoading && !templateError && (
            <RecordingOverride
              account={account}
              values={values.recording}
              isAzure={isAzure}
              error={recordingError}
              onChange={(recording) => setDraft({ ...draft, recording })}
            />
          )}
        </Stack>
      </SheetBody>
      <SheetSaveFooter
        dirty={dirty}
        pending={update.isPending}
        disabledReason={recordingError ? "Fix the highlighted fields first" : undefined}
        onDiscard={discard}
        onSave={save}
      />
    </>
  );
};
