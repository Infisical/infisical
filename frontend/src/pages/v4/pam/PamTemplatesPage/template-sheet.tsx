import { type HTMLAttributes, useId, useRef, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { Select } from "@infisical/cipher/ui/select";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import {
  Sheet,
  SheetAside,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader
} from "@infisical/cipher/ui/sheet";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Switch } from "@infisical/cipher/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@infisical/cipher/ui/tabs";
import { SmallText } from "@infisical/cipher/ui/text";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { useParams } from "@tanstack/react-router";
import { format } from "date-fns";

import { APP_CONNECTION_MAP } from "@app/helpers/appConnections";
import { cleanOutputMasking, parseOutputMasking } from "@app/helpers/pamColumnMasking";
import { hasPolicyNumberError } from "@app/helpers/pamPolicies";
import {
  getAzureContainerNameError,
  PAM_RECORDING_BACKEND_CONNECTION_APPS,
  type TPamExternalRecordingBackend
} from "@app/helpers/pamRecordingStorage";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  accountTypeRequiresRecording,
  getRotationIntervalOptions,
  isRotatablePamAccountType,
  maxGeneratedPasswordLength,
  pamAccountTypeSupportsSessionLogMasking,
  PamPolicyType,
  type TPamAccountTemplateDetail,
  type TPamAccountTypeMetadata,
  type TUpdatePamAccountTemplateDTO
} from "@app/hooks/api/pam";
import { PamSheetTab } from "@app/hooks/usePamSheetState";
import { providerMedia } from "@app/pages/v4/components/provider-label";
import { ProviderLogo } from "@app/pages/v4/components/provider-logo";

import { errorMessage, failed, saved, toast } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { GatewayPicker } from "../../networking/gateway-picker";
import { SaveFooterSlot, SheetSaveFooter, useSheetDiscardGuard } from "../sheet-save";
import {
  BooleanPolicyEditor,
  CommandBlockingEditor,
  DevicePosturePolicyEditor,
  DurationPolicyEditor,
  MaxAccessDurationEditor,
  MaxRowsReturnedEditor,
  OutputMaskingPolicyEditor,
  type PolicyEditorProps
} from "./policy-editors";

const POLICY_EDITORS: Partial<
  Record<PamPolicyType, (props: PolicyEditorProps) => React.JSX.Element>
> = {
  [PamPolicyType.RequiresApproval]: BooleanPolicyEditor,
  [PamPolicyType.AllowAutoApproval]: BooleanPolicyEditor,
  [PamPolicyType.AllowBreakGlass]: BooleanPolicyEditor,
  [PamPolicyType.RequireMfa]: BooleanPolicyEditor,
  [PamPolicyType.RequireReason]: BooleanPolicyEditor,
  [PamPolicyType.MaxSessionDuration]: DurationPolicyEditor,
  [PamPolicyType.MaxAccessDuration]: MaxAccessDurationEditor,
  [PamPolicyType.CommandBlocking]: CommandBlockingEditor,
  [PamPolicyType.OutputMasking]: OutputMaskingPolicyEditor,
  [PamPolicyType.MaxRowsReturned]: MaxRowsReturnedEditor,
  [PamPolicyType.DevicePosture]: DevicePosturePolicyEditor
};

const APPROVAL_DEPENDENT_POLICIES = [
  PamPolicyType.AllowAutoApproval,
  PamPolicyType.AllowBreakGlass,
  PamPolicyType.MaxAccessDuration
];
const DEFAULT_INTERVAL = 86400;

type Policies = Record<string, unknown>;
type TabProps = {
  template: TPamAccountTemplateDetail;
  panel: HTMLAttributes<HTMLDivElement>;
  onDirtyChange: (dirty: boolean) => void;
};

const settingsOf = (template: TPamAccountTemplateDetail) =>
  (template.settings ?? {}) as Record<string, unknown>;
const policiesOf = (template: TPamAccountTemplateDetail) => (template.policies ?? {}) as Policies;

const stable = (value: unknown) =>
  JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
        )
      : entry
  );
const same = (a: unknown, b: unknown) => stable(a) === stable(b);

const isEmptyMasking = (value: unknown) => cleanOutputMasking(parseOutputMasking(value)) === null;

const cleanPolicies = (policies: Policies) => {
  const out: Policies = {};
  Object.entries(policies).forEach(([key, value]) => {
    if (value === null || value === undefined) return;
    if (typeof value === "string" && !value.trim()) return;
    if (key === PamPolicyType.OutputMasking && isEmptyMasking(value)) return;
    out[key] = value;
  });
  if (out[PamPolicyType.RequiresApproval] !== true)
    APPROVAL_DEPENDENT_POLICIES.forEach((dependent) => delete out[dependent]);
  return out;
};

const useTemplateSave = (template: TPamAccountTemplateDetail) => {
  const update = useV4Adapter("pam").useUpdateTemplate();
  const save = async (patch: Omit<TUpdatePamAccountTemplateDTO, "templateId">) => {
    try {
      const result = await update.mutateAsync({ templateId: template.id, ...patch });
      saved("Template updated");
      return result;
    } catch (error) {
      failed("Could not update the template", error);
      return undefined;
    }
  };
  return { save, pending: update.isPending };
};

const intervalOptions = (current?: number | null) =>
  getRotationIntervalOptions(current).map((option) => ({
    value: String(option.seconds),
    label: option.label
  }));

type Requirements = {
  length: number;
  uppercase: number;
  lowercase: number;
  digits: number;
  symbols: number;
  allowedSymbols: string;
};

const REQUIREMENT_FIELDS = [
  { key: "length", label: "Min length" },
  { key: "uppercase", label: "Min uppercase" },
  { key: "lowercase", label: "Min lowercase" },
  { key: "digits", label: "Min numbers" },
  { key: "symbols", label: "Min symbols" }
] as const;

const requirementsOf = (
  template: TPamAccountTemplateDetail,
  defaultLength: number
): Requirements => {
  const pw = (settingsOf(template).passwordRequirements ?? {}) as {
    length?: number;
    required?: Partial<Record<"uppercase" | "lowercase" | "digits" | "symbols", number>>;
    allowedSymbols?: string;
  };
  return {
    length: pw.length ?? defaultLength,
    uppercase: pw.required?.uppercase ?? 1,
    lowercase: pw.required?.lowercase ?? 1,
    digits: pw.required?.digits ?? 1,
    symbols: pw.required?.symbols ?? 1,
    allowedSymbols: pw.allowedSymbols ?? "-_.~!*"
  };
};

const requirementErrors = (values: Requirements, maxLength: number) => {
  const errors: Partial<Record<keyof Requirements, string>> = {};
  (["uppercase", "lowercase", "digits", "symbols"] as const).forEach((key) => {
    if (values[key] < 0) errors[key] = "Cannot be negative";
  });
  const total = values.uppercase + values.lowercase + values.digits + values.symbols;
  if (values.length < 1 || values.length > maxLength)
    errors.length = `Length must be between 1 and ${maxLength}`;
  else if (total === 0) errors.length = "Require at least one character type";
  else if (total > values.length) errors.length = "Length must be at least the sum of the minimums";
  return errors;
};

type Schedule = { enabled: boolean; intervalSeconds: number };

const scheduleOf = (template: TPamAccountTemplateDetail, key: "rotation" | "heartbeat") => {
  const schedule = (settingsOf(template)[key] ?? {}) as {
    enabled?: boolean;
    intervalSeconds?: number | null;
  };
  return {
    enabled: Boolean(schedule.enabled),
    intervalSeconds: schedule.intervalSeconds ?? DEFAULT_INTERVAL
  };
};

const RotationImpact = ({ template }: { template: TPamAccountTemplateDetail }) => {
  const impact = template.rotationImpact;
  if (!impact || impact.needsRotationAccount === 0) return null;
  const one = impact.needsRotationAccount === 1;
  const ready =
    impact.willRotate > 0
      ? ` ${impact.willRotate} ${impact.willRotate === 1 ? "account is" : "accounts are"} ready to rotate.`
      : "";
  return (
    <Alert
      tone="warn"
      title={`${impact.needsRotationAccount} ${one ? "account" : "accounts"} won't rotate yet`}
    >
      {`Set a rotation account on ${one ? "it" : "them"} to enable rotation.${ready}`}
    </Alert>
  );
};

type Recording = {
  backend: "postgres" | TPamExternalRecordingBackend;
  connectionId: string | null;
  bucket: string;
  region: string;
  keyPrefix: string;
  container: string;
  blobPrefix: string;
};

const STORAGE_SWITCH_WARNING =
  "Recordings made before switching storage backends can't be viewed in Infisical, even if you copy them.";

const recordingOf = (template: TPamAccountTemplateDetail): Recording => {
  const settings = settingsOf(template);
  const s3 = (settings.recordingS3Config ?? {}) as Record<string, string>;
  const azure = (settings.recordingAzureBlobConfig ?? {}) as Record<string, string>;
  return {
    backend: (settings.recordingStorageBackend as Recording["backend"] | undefined) ?? "postgres",
    connectionId: template.recordingConnectionId ?? null,
    bucket: s3.bucket ?? "",
    region: s3.region ?? "",
    keyPrefix: s3.keyPrefix ?? "",
    container: azure.container ?? "",
    blobPrefix: azure.keyPrefix ?? ""
  };
};

const backendApps = (backend: Recording["backend"]): AppConnection[] =>
  backend === "postgres" ? [] : PAM_RECORDING_BACKEND_CONNECTION_APPS[backend];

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

type Masking = { builtIn: boolean; patterns: string };

type GeneralDraft = {
  policies: Policies;
  requirements: Requirements;
  rotation: Schedule;
  heartbeat: Schedule;
  gateway: { gatewayId: string | null; gatewayPoolId: string | null };
  recording: Recording;
  masking: Masking;
};

const generalOf = (template: TPamAccountTemplateDetail): GeneralDraft => {
  const settings = settingsOf(template);
  return {
    policies: policiesOf(template),
    requirements: requirementsOf(template, Math.min(32, maxGeneratedPasswordLength(template.type))),
    rotation: scheduleOf(template, "rotation"),
    heartbeat: scheduleOf(template, "heartbeat"),
    gateway: {
      gatewayId: template.gatewayId ?? null,
      gatewayPoolId: template.gatewayPoolId ?? null
    },
    recording: recordingOf(template),
    masking: {
      builtIn: settings.sessionLogMaskingBuiltInDetection === true,
      patterns:
        typeof settings.sessionLogMaskingPatterns === "string"
          ? settings.sessionLogMaskingPatterns
          : ""
    }
  };
};

const changedParts = (draft: GeneralDraft, stored: GeneralDraft) => ({
  policies: !same(cleanPolicies(draft.policies), cleanPolicies(stored.policies)),
  requirements: !same(draft.requirements, stored.requirements),
  rotation: !same(draft.rotation, stored.rotation),
  heartbeat: !same(draft.heartbeat, stored.heartbeat),
  gateway: !same(draft.gateway, stored.gateway),
  recording: !same(draft.recording, stored.recording),
  masking: !same(draft.masking, stored.masking)
});

const PoliciesCard = ({
  template,
  meta,
  policies,
  onChange
}: {
  template: TPamAccountTemplateDetail;
  meta?: TPamAccountTypeMetadata;
  policies: Policies;
  onChange: (policies: Policies) => void;
}) => {
  const requiresApproval = policies[PamPolicyType.RequiresApproval] === true;
  const applicable = (meta?.applicablePolicies ?? []).filter(
    (policy) =>
      POLICY_EDITORS[policy.key] &&
      (!APPROVAL_DEPENDENT_POLICIES.includes(policy.key) || requiresApproval)
  );

  return (
    <SettingsCard title="Policies">
      {applicable.length ? (
        <Stack gap={20}>
          {applicable.map((policy) => {
            const Editor = POLICY_EDITORS[policy.key]!;
            return (
              <Editor
                key={policy.key}
                policy={policy}
                accountType={template.type}
                value={policies[policy.key]}
                onChange={(value) => onChange({ ...policies, [policy.key]: value })}
              />
            );
          })}
        </Stack>
      ) : (
        <SmallText muted>No policies apply to this account type.</SmallText>
      )}
    </SettingsCard>
  );
};

const RequirementsCard = ({
  values,
  errors,
  maxLength,
  onChange
}: {
  values: Requirements;
  errors: Partial<Record<keyof Requirements, string>>;
  maxLength: number;
  onChange: (values: Requirements) => void;
}) => {
  const edit = (patch: Partial<Requirements>) => onChange({ ...values, ...patch });
  return (
    <SettingsCard
      title="Credential requirements"
      description="Applies at onboarding and on rotation."
    >
      <Stack gap={16}>
        <Grid columns={2} gap={12}>
          {REQUIREMENT_FIELDS.map(({ key, label }) => (
            <Field
              key={key}
              label={label}
              error={errors[key]}
              description={key === "length" ? `1 to ${maxLength} characters` : undefined}
            >
              <Input
                type="number"
                width="xs"
                max={key === "length" ? maxLength : undefined}
                value={String(values[key])}
                invalid={Boolean(errors[key])}
                onChange={(event) => edit({ [key]: Number(event.target.value) })}
                onWheel={(event) => event.currentTarget.blur()}
              />
            </Field>
          ))}
        </Grid>
        <Field
          label="Allowed symbols"
          description="Quotes, backticks, backslashes, semicolons, and question marks are not allowed."
        >
          <Input
            mono
            placeholder="-_.~!*"
            value={values.allowedSymbols}
            onChange={(event) => edit({ allowedSymbols: event.target.value })}
          />
        </Field>
      </Stack>
    </SettingsCard>
  );
};

const ScheduleCard = ({
  value,
  storedInterval,
  title,
  description,
  switchLabel,
  intervalLabel,
  onChange,
  children
}: {
  value: Schedule;
  storedInterval: number;
  title: string;
  description?: string;
  switchLabel: string;
  intervalLabel: string;
  onChange: (value: Schedule) => void;
  children?: React.ReactNode;
}) => (
  <SettingsCard
    title={title}
    description={description}
    action={
      <Switch
        aria-label={switchLabel}
        checked={value.enabled}
        onCheckedChange={(enabled) => onChange({ ...value, enabled })}
      />
    }
  >
    {value.enabled && (
      <Stack gap={16}>
        {children}
        <Field label={intervalLabel}>
          <Select
            label={intervalLabel}
            width="md"
            value={String(value.intervalSeconds)}
            options={intervalOptions(storedInterval)}
            onValueChange={(next) => onChange({ ...value, intervalSeconds: Number(next) })}
          />
        </Field>
      </Stack>
    )}
  </SettingsCard>
);

const GatewayCard = ({
  value,
  onChange
}: {
  value: GeneralDraft["gateway"];
  onChange: (value: GeneralDraft["gateway"]) => void;
}) => (
  <SettingsCard title="Gateway">
    <Field description="Used to reach accounts unless overridden on the account.">
      <GatewayPicker
        label="Gateway"
        noGatewayLabel="No gateway"
        value={value}
        onChange={onChange}
      />
    </Field>
  </SettingsCard>
);

const recordingErrors = (values: Recording) => ({
  connectionId:
    values.backend !== "postgres" && !values.connectionId ? "Select a connection" : undefined,
  bucket: values.backend === "aws-s3" && !values.bucket.trim() ? "Bucket is required" : undefined,
  container:
    values.backend === "azure-blob"
      ? (getAzureContainerNameError(values.container.trim()) ?? undefined)
      : undefined
});

const RecordingCard = ({
  template,
  typeName,
  values,
  storedBackend,
  showErrors,
  onChange
}: {
  template: TPamAccountTemplateDetail;
  typeName: string;
  values: Recording;
  storedBackend: Recording["backend"];
  showErrors: boolean;
  onChange: (values: Recording) => void;
}) => {
  const { orgId } = useParams({ from: v4Path("/organizations/$orgId") });
  const { data: projectId = "" } = useV4Adapter("access").usePamProjectId(orgId);
  const { data: connections = [] } = useV4Adapter("pam").useRecordingConnections(projectId);
  const edit = (patch: Partial<Recording>) => onChange({ ...values, ...patch });
  const isExternal = values.backend !== "postgres";
  const isS3 = values.backend === "aws-s3";
  const isAzure = values.backend === "azure-blob";
  const storageNoun = isAzure ? "container" : "bucket";
  const apps = backendApps(values.backend);
  const appNames = apps.map((app) => APP_CONNECTION_MAP[app].name).join(" or ");
  const backendConnections = connections.filter((connection) => apps.includes(connection.app));
  const connectionApp = connections.find(
    (connection) => connection.id === values.connectionId
  )?.app;
  const changeBackend = (backend: Recording["backend"]) => {
    const fits = connectionApp !== undefined && backendApps(backend).includes(connectionApp);
    edit({ backend, ...(fits ? {} : { connectionId: null }) });
  };
  const errors: Partial<ReturnType<typeof recordingErrors>> = showErrors
    ? recordingErrors(values)
    : {};

  return (
    <SettingsCard title="Session recording">
      <Stack gap={16}>
        <Field label="Storage backend">
          <Select
            label="Storage backend"
            value={values.backend}
            options={[
              { value: "postgres", label: "Internal database" },
              { value: "aws-s3", label: "S3 bucket" },
              { value: "azure-blob", label: "Azure Blob Storage" }
            ]}
            onValueChange={(backend) => changeBackend(backend as Recording["backend"])}
          />
        </Field>
        {accountTypeRequiresRecording(template.type) && !isExternal && (
          <Alert tone="warn" title="Accounts cannot be launched">
            {`${typeName} accounts need external recording storage. Accounts using this template can still be created, but sessions can't launch until it is configured.`}
          </Alert>
        )}
        {!isExternal && values.backend !== storedBackend && (
          <Alert tone="warn" title="Changing storage backend affects existing recordings">
            {STORAGE_SWITCH_WARNING}
          </Alert>
        )}
        {isExternal && (
          <>
            <Alert tone="warn" title={`Changing ${storageNoun} affects existing recordings`}>
              {`Existing recordings stay in the old ${storageNoun}. Copy them over under the same names to keep playing them back. ${STORAGE_SWITCH_WARNING}`}
            </Alert>
            <Field
              label="Connection"
              error={errors.connectionId}
              description={
                backendConnections.length
                  ? `The ${appNames} connection used to access the ${storageNoun}.`
                  : `No ${appNames} connections found. Create one from the App Connections page.`
              }
            >
              <Combobox
                label="Connection"
                placeholder="Select a connection"
                value={values.connectionId ?? ""}
                invalid={Boolean(errors.connectionId)}
                options={backendConnections.map((connection) => ({
                  value: connection.id,
                  label: connection.name,
                  meta: connection.providerName,
                  media: providerMedia("app-connection", connection.app)
                }))}
                onValueChange={(connectionId) => edit({ connectionId: connectionId || null })}
              />
            </Field>
          </>
        )}
        {isAzure && (
          <>
            <Field label="Container" error={errors.container}>
              <Input
                mono
                placeholder="pam-recordings"
                value={values.container}
                invalid={Boolean(errors.container)}
                onChange={(event) => edit({ container: event.target.value })}
              />
            </Field>
            <Field
              label="Blob name prefix"
              optional
              description="Prefix for blob names in the container."
            >
              <Input
                mono
                placeholder="pam-recordings/"
                value={values.blobPrefix}
                onChange={(event) => edit({ blobPrefix: event.target.value })}
              />
            </Field>
          </>
        )}
        {isS3 && (
          <>
            <Field label="Bucket" error={errors.bucket}>
              <Input
                mono
                placeholder="my-recordings-bucket"
                value={values.bucket}
                invalid={Boolean(errors.bucket)}
                onChange={(event) => edit({ bucket: event.target.value })}
              />
            </Field>
            {connectionApp !== AppConnection.S3Compatible && (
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
            <Field label="Key prefix" optional>
              <Input
                mono
                placeholder="pam-recordings/"
                value={values.keyPrefix}
                onChange={(event) => edit({ keyPrefix: event.target.value })}
              />
            </Field>
          </>
        )}
      </Stack>
    </SettingsCard>
  );
};

const MaskingCard = ({
  values,
  onChange
}: {
  values: Masking;
  onChange: (values: Masking) => void;
}) => (
  <SettingsCard title="Session log masking">
    <Stack gap={16}>
      <Switch
        layout="row"
        label={
          <Inline gap={8} align="center">
            Built-in detection
            <Badge tone="ok">Recommended</Badge>
          </Inline>
        }
        description="API keys and tokens from known providers, and the account's own credentials, are masked automatically."
        checked={values.builtIn}
        onCheckedChange={(builtIn) => onChange({ ...values, builtIn })}
      />
      <Field label="Custom patterns" description="One regex per line.">
        <Textarea
          mono
          rows={5}
          placeholder={"acme_[a-z0-9]{24}\ninternal-vault://\\S+"}
          value={values.patterns}
          onChange={(event) => onChange({ ...values, patterns: event.target.value })}
        />
      </Field>
    </Stack>
  </SettingsCard>
);

const generalSettings = (
  template: TPamAccountTemplateDetail,
  draft: GeneralDraft,
  changed: ReturnType<typeof changedParts>,
  connectionApp?: AppConnection
) => {
  const settings: Record<string, unknown> = { ...settingsOf(template) };
  const { requirements, recording, masking } = draft;
  if (changed.requirements)
    settings.passwordRequirements = {
      length: requirements.length,
      required: {
        uppercase: requirements.uppercase,
        lowercase: requirements.lowercase,
        digits: requirements.digits,
        symbols: requirements.symbols
      },
      ...(requirements.allowedSymbols ? { allowedSymbols: requirements.allowedSymbols } : {})
    };
  (["rotation", "heartbeat"] as const).forEach((key) => {
    if (changed[key])
      settings[key] = {
        enabled: draft[key].enabled,
        intervalSeconds: draft[key].enabled ? draft[key].intervalSeconds : null
      };
  });
  if (changed.recording) {
    settings.recordingStorageBackend = recording.backend;
    if (recording.backend === "aws-s3" && recording.bucket)
      settings.recordingS3Config = {
        bucket: recording.bucket,
        ...(connectionApp === AppConnection.S3Compatible
          ? {}
          : { region: recording.region || "us-east-1" }),
        ...(recording.keyPrefix ? { keyPrefix: recording.keyPrefix } : {})
      };
    else delete settings.recordingS3Config;
    if (recording.backend === "azure-blob" && recording.container)
      settings.recordingAzureBlobConfig = {
        container: recording.container.trim(),
        ...(recording.blobPrefix ? { keyPrefix: recording.blobPrefix } : {})
      };
    else delete settings.recordingAzureBlobConfig;
  }
  if (changed.masking) {
    settings.sessionLogMaskingBuiltInDetection = masking.builtIn;
    if (masking.patterns.trim()) settings.sessionLogMaskingPatterns = masking.patterns.trim();
    else delete settings.sessionLogMaskingPatterns;
  }
  return settings;
};

const GeneralTab = ({
  template,
  meta,
  panel,
  onDirtyChange
}: TabProps & { meta?: TPamAccountTypeMetadata }) => {
  const { orgId } = useParams({ from: v4Path("/organizations/$orgId") });
  const { data: projectId = "" } = useV4Adapter("access").usePamProjectId(orgId);
  const { data: connections = [] } = useV4Adapter("pam").useRecordingConnections(projectId);
  const { save, pending } = useTemplateSave(template);
  const stored = generalOf(template);
  const [draft, setDraftState] = useState<GeneralDraft | null>(null);
  // Policy editors keep a half-typed entry and its error in their own state, so discarding remounts them.
  const [discards, setDiscards] = useState(0);
  const draftRef = useRef(draft);
  const values = draft ?? stored;
  const changed = changedParts(values, stored);
  const dirty = Object.values(changed).some(Boolean);
  const setDraft = (next: GeneralDraft | null) => {
    draftRef.current = next;
    setDraftState(next);
    onDirtyChange(Boolean(next) && Object.values(changedParts(next!, stored)).some(Boolean));
  };
  const edit = (patch: Partial<GeneralDraft>) => setDraft({ ...values, ...patch });
  const typeName = meta?.name ?? template.type;
  const showGatewaySettings = meta?.requiresGateway !== false;
  const rotatable = isRotatablePamAccountType(template.type);
  const maxLength = maxGeneratedPasswordLength(template.type);
  const requirementProblems =
    rotatable && changed.requirements ? requirementErrors(values.requirements, maxLength) : {};
  const recordingProblems =
    showGatewaySettings && changed.recording ? recordingErrors(values.recording) : {};
  const hasErrors =
    Object.keys(requirementProblems).length > 0 ||
    Object.values(recordingProblems).some(Boolean) ||
    (changed.policies && hasPolicyNumberError(values.policies));

  const submit = async () => {
    if (hasErrors) return;
    const submitted = draft;
    const connectionApp = connections.find(
      (connection) => connection.id === values.recording.connectionId
    )?.app;
    const settingsChanged =
      changed.requirements ||
      changed.rotation ||
      changed.heartbeat ||
      changed.recording ||
      changed.masking;
    const result = await save({
      ...(changed.policies ? { policies: cleanPolicies(values.policies) } : {}),
      ...(settingsChanged
        ? { settings: generalSettings(template, values, changed, connectionApp) }
        : {}),
      ...(changed.gateway ? values.gateway : {}),
      ...(changed.recording
        ? {
            recordingConnectionId:
              values.recording.backend === "postgres" ? null : values.recording.connectionId
          }
        : {})
    });
    if (!result) return;
    if (draftRef.current === submitted) setDraft(null);
    else onDirtyChange(true);
    if (changed.recording && result.corsProbeUrl) await probeCors(result.corsProbeUrl);
  };

  return (
    <>
      <SheetBody {...panel}>
        <Stack gap={16}>
          <PoliciesCard
            key={discards}
            template={template}
            meta={meta}
            policies={values.policies}
            onChange={(policies) => edit({ policies })}
          />
          {rotatable && (
            <>
              <RequirementsCard
                values={values.requirements}
                errors={requirementProblems}
                maxLength={maxLength}
                onChange={(requirements) => edit({ requirements })}
              />
              <ScheduleCard
                value={values.rotation}
                storedInterval={stored.rotation.intervalSeconds}
                title="Automatic rotation"
                description="When off, credentials rotate only when triggered manually."
                switchLabel="Automatically rotate credentials"
                intervalLabel="Rotate every"
                onChange={(rotation) => edit({ rotation })}
              >
                <RotationImpact template={template} />
              </ScheduleCard>
            </>
          )}
          <ScheduleCard
            value={values.heartbeat}
            storedInterval={stored.heartbeat.intervalSeconds}
            title="Credential health"
            description="Checks that stored credentials still work and shows the result on each account."
            switchLabel="Check credentials"
            intervalLabel="Check every"
            onChange={(heartbeat) => edit({ heartbeat })}
          />
          {showGatewaySettings && (
            <>
              <GatewayCard value={values.gateway} onChange={(gateway) => edit({ gateway })} />
              <RecordingCard
                template={template}
                typeName={typeName}
                values={values.recording}
                storedBackend={stored.recording.backend}
                showErrors={changed.recording}
                onChange={(recording) => edit({ recording })}
              />
              {pamAccountTypeSupportsSessionLogMasking(template.type) && (
                <MaskingCard values={values.masking} onChange={(masking) => edit({ masking })} />
              )}
            </>
          )}
        </Stack>
      </SheetBody>
      <SheetSaveFooter
        dirty={dirty}
        pending={pending}
        disabledReason={hasErrors ? "Fix the highlighted fields first" : undefined}
        onDiscard={() => {
          setDraft(null);
          setDiscards((count) => count + 1);
        }}
        onSave={submit}
      />
    </>
  );
};

type Details = { name: string; description: string };

const DetailsTab = ({ template, panel, onDirtyChange }: TabProps) => {
  const { save, pending } = useTemplateSave(template);
  const stored: Details = { name: template.name, description: template.description ?? "" };
  const [draft, setDraftState] = useState<Details | null>(null);
  const draftRef = useRef(draft);
  const values = draft ?? stored;
  const dirty = !same(values, stored);
  const setDraft = (next: Details | null) => {
    draftRef.current = next;
    setDraftState(next);
    onDirtyChange(Boolean(next) && !same(next, stored));
  };
  const edit = (patch: Partial<Details>) => setDraft({ ...values, ...patch });
  const errors = {
    name: values.name.trim() ? undefined : "Name is required",
    description:
      values.description.length > 256 ? "Keep the description under 256 characters" : undefined
  };
  if (!errors.name && values.name.length > 64) errors.name = "Keep the name under 64 characters";
  const hasErrors = Boolean(errors.name || errors.description);

  return (
    <>
      <SheetBody {...panel}>
        <form
          id="pam-template-details"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!dirty || hasErrors) return;
            const submitted = draft;
            const result = await save({
              name: values.name.trim(),
              description: values.description || null
            });
            if (result && draftRef.current === submitted) setDraft(null);
          }}
        >
          <SettingsCard title="Details">
            <Stack gap={16}>
              <Field label="Name" error={errors.name}>
                <Input
                  value={values.name}
                  invalid={Boolean(errors.name)}
                  autoComplete="off"
                  onChange={(event) => edit({ name: event.target.value })}
                />
              </Field>
              <Field label="Description" optional error={errors.description}>
                <Textarea
                  rows={3}
                  value={values.description}
                  aria-invalid={Boolean(errors.description) || undefined}
                  onChange={(event) => edit({ description: event.target.value })}
                />
              </Field>
            </Stack>
          </SettingsCard>
        </form>
      </SheetBody>
      <SheetSaveFooter
        dirty={dirty}
        pending={pending}
        form="pam-template-details"
        disabledReason={hasErrors ? "Fix the highlighted fields first" : undefined}
        onDiscard={() => setDraft(null)}
      />
    </>
  );
};

const TemplateSummary = ({ template }: { template: TPamAccountTemplateDetail }) => (
  <DataList
    variant="props"
    items={[
      ...(template.description ? [["Description", template.description] as [string, string]] : []),
      ["Accounts", `${template.accountCount} using this template`],
      ["Created", format(new Date(template.createdAt), "MMM d, yyyy")]
    ]}
  />
);

const TemplateTabContent = ({
  template,
  tab,
  meta,
  error,
  panel,
  onDirtyChange
}: {
  template?: TPamAccountTemplateDetail;
  tab: PamSheetTab;
  meta?: TPamAccountTypeMetadata;
  error: unknown;
  panel: HTMLAttributes<HTMLDivElement>;
  onDirtyChange: (dirty: boolean) => void;
}) => {
  if (template && tab === PamSheetTab.Configuration)
    return (
      <DetailsTab
        key={template.id}
        template={template}
        panel={panel}
        onDirtyChange={onDirtyChange}
      />
    );
  if (template)
    return (
      <GeneralTab
        key={template.id}
        template={template}
        meta={meta}
        panel={panel}
        onDirtyChange={onDirtyChange}
      />
    );
  return (
    <SheetBody>
      {error ? (
        <EmptyState
          size="sm"
          icon="alert"
          title="Could not load this template"
          description={errorMessage(error) || "Please try again."}
        />
      ) : (
        <Stack gap={16}>
          <Skeleton height={32} width={240} />
          <Skeleton lines={6} />
        </Stack>
      )}
    </SheetBody>
  );
};

const TEMPLATE_TABS = [
  { value: PamSheetTab.General, label: "General" },
  { value: PamSheetTab.Configuration, label: "Configuration" }
];

export const TemplateSheet = ({
  templateId,
  tab,
  onTabChange,
  onClose
}: {
  templateId?: string;
  tab: PamSheetTab;
  onTabChange: (tab: string) => void;
  onClose: () => void;
}) => {
  const pam = useV4Adapter("pam");
  const { data: template, error } = pam.useTemplate(templateId);
  const { data: accountTypes = [] } = pam.useAccountTypes();
  const [dirty, setDirty] = useState(false);
  const [footer, setFooter] = useState<HTMLElement | null>(null);
  const guard = useSheetDiscardGuard({
    dirty,
    onClose: () => {
      setDirty(false);
      onClose();
    },
    onTabChange: (next) => {
      setDirty(false);
      onTabChange(next);
    }
  });
  const meta = accountTypes.find((entry) => entry.type === template?.type);
  const tabsId = useId();
  const panel = {
    role: "tabpanel",
    id: `${tabsId}-panel`,
    "aria-labelledby": `${tabsId}-${tab}`
  };

  return (
    <>
      <Sheet open={Boolean(templateId)} onOpenChange={(open) => !open && guard.requestClose()}>
        <SheetContent size="xl">
          <SheetAside
            mainLabel="Template"
            media={meta && <ProviderLogo icon={meta.icon} alt={meta.name} />}
            title={template?.name ?? "Template"}
            badges={template && <Badge tone="outline">{meta?.name ?? template.type}</Badge>}
          >
            {template ? <TemplateSummary template={template} /> : <Skeleton lines={4} />}
          </SheetAside>
          <SheetHeader
            tabs={
              template && (
                <Tabs value={tab} onChange={guard.requestTab}>
                  <TabsList aria-label="Template sections">
                    {TEMPLATE_TABS.map(({ value, label }) => (
                      <TabsTrigger
                        key={value}
                        value={value}
                        id={`${tabsId}-${value}`}
                        aria-controls={panel.id}
                      >
                        {label}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
              )
            }
          />
          <SaveFooterSlot value={footer}>
            <TemplateTabContent
              template={template}
              tab={tab}
              meta={meta}
              error={error}
              panel={panel}
              onDirtyChange={setDirty}
            />
          </SaveFooterSlot>
          {template && <SheetFooter ref={setFooter} />}
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog
        {...guard.discardDialogProps}
        description="Your unsaved changes to this template will be lost."
      />
    </>
  );
};
