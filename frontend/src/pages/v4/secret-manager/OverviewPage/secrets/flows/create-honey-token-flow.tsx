import {
  type Dispatch,
  Fragment,
  type ReactNode,
  type SetStateAction,
  useEffect,
  useRef,
  useState
} from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { FieldMapping, FieldMappingRow } from "@infisical/cipher/patterns/field-mapping";
import { Alert, AlertDescription } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox, ComboboxFooterAction } from "@infisical/cipher/ui/combobox";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Field, FieldError } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Media, Tile } from "@infisical/cipher/ui/item";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { Select } from "@infisical/cipher/ui/select";
import { Textarea } from "@infisical/cipher/ui/textarea";
import slugify from "@sindresorhus/slugify";
import { z } from "zod";

import {
  OrgPermissionHoneyTokenActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import {
  ProjectPermissionHoneyTokenActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  buildHoneyTokenConfig,
  DEFAULT_OPENAI_HONEY_TOKEN_PROJECT_NAME,
  getOpenAIHoneyTokenProjectError,
  HONEY_TOKEN_DEFAULT_SECRET_NAMES,
  HONEY_TOKEN_MAP,
  OPENAI_HONEY_TOKEN_PROJECT_NAME_MAX_LENGTH,
  OpenAIHoneyTokenProjectMode
} from "@app/helpers/honeyTokens";
import { isInfisicalCloud } from "@app/helpers/platform";
import type { TChannelForm } from "@app/hooks/api/alerts/types";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  AwsHoneyTokenDeploymentUnavailableReason,
  HoneyTokenManagedBy,
  HoneyTokenType
} from "@app/hooks/api/honeyTokens/enums";
import { slugSchema } from "@app/lib/schemas/slugSchema";

import { useOrgId, useOrgPermission, useProjectPermission } from "../../../../access/permissions";
import type { TFieldErrors } from "../../../../cert-manager/SettingsPage/alert-model";
import { useOrgConnectionCreateAction } from "../../../../components/connection-create-action";
import { PickerBackTitle } from "../../../../components/picker-back-title";
import { ProviderIcon } from "../../../../components/provider-icon";
import { useV4Adapter } from "../../../../data/adapters";
import { environmentOptions } from "../environment-picker";
import { useCreateBlock } from "../row-actions/permissions";
import {
  buildProjectAdminsChannel,
  canManageFailureAlert,
  failureAlertSchema,
  HONEY_TOKEN_TRIGGER_ALERT,
  type TSavedFailureAlert
} from "../secret-sync/failure-alert";
import { AlertChannelsFields } from "../secret-sync/failure-alert-fields";
import { ProviderLogo } from "./provider-logo";
import { InfoTip } from "./secret-rotation/fields";
import { secretsAt } from "./shared";
import type { AddFlowProps } from "./types";

import styles from "./flows.module.css";

export const HONEY_TOKEN_DOCS_URL =
  "https://infisical.com/docs/documentation/platform/honey-tokens/overview";
export const HONEY_TOKEN_STEPS = [
  {
    key: "configuration",
    name: "Configuration",
    title: "Choose where to plant it"
  },
  {
    key: "mapping",
    name: "Mapping",
    title: "Map the generated credentials"
  },
  {
    key: "details",
    name: "Details",
    title: "Add honey token details"
  },
  {
    key: "alerts",
    name: "Alerts",
    title: "Set up trigger alerts"
  }
] as const;
const MAPPING_ITEMS: Record<
  HoneyTokenType,
  { field: string; name: string; icon: "key" | "lock" }[]
> = {
  [HoneyTokenType.AWS]: [
    { field: "accessKeyId", name: "Access Key ID", icon: "key" },
    { field: "secretAccessKey", name: "Secret Access Key", icon: "lock" }
  ],
  [HoneyTokenType.OpenAI]: [{ field: "apiKey", name: "API Key", icon: "key" }]
};
const MAPPING_NOTES: Record<HoneyTokenType, string> = {
  [HoneyTokenType.AWS]:
    "These appear as normal secrets but belong to an IAM user with no permissions. Any API call made with them triggers an alert.",
  [HoneyTokenType.OpenAI]:
    "This appears as a normal secret but belongs to a locked-down OpenAI project. Its first use triggers an alert."
};
const FLOW_DESCRIPTIONS: Record<HoneyTokenType, string> = {
  [HoneyTokenType.AWS]: "Plant a decoy AWS credential that alerts when anyone uses it.",
  [HoneyTokenType.OpenAI]: "Plant a decoy OpenAI API key that alerts the first time anyone uses it."
};

export const defaultMapping = (type: HoneyTokenType) => ({
  ...HONEY_TOKEN_DEFAULT_SECRET_NAMES[type]
});
/** The form mapping for a token's mapped secret names, in the order the provider lists its fields. */
export const mappingOf = (type: HoneyTokenType, keys: string[]) => {
  const defaults = defaultMapping(type);
  return Object.fromEntries(
    MAPPING_ITEMS[type].map((item, index) => [item.field, keys[index] ?? defaults[item.field]])
  );
};
export const mappedKeysOf = (type: HoneyTokenType, mapping: Record<string, string>) =>
  MAPPING_ITEMS[type].map((item) => (mapping[item.field] ?? "").trim());

const OPENAI_PROJECT_SHAPE = {
  openaiProjectMode: z.nativeEnum(OpenAIHoneyTokenProjectMode).optional(),
  openaiProjectId: z.string().optional(),
  newOpenAIProjectName: z.string().optional()
};

const CONFIGURATION_SCHEMAS: Record<HoneyTokenType, z.ZodRawShape> = {
  [HoneyTokenType.AWS]: {
    managedBy: z.nativeEnum(HoneyTokenManagedBy, { required_error: "Select an AWS account" })
  },
  [HoneyTokenType.OpenAI]: {
    connectionId: z
      .string({ required_error: "Select an OpenAI connection" })
      .min(1, "Select an OpenAI connection")
  }
};

export const honeyTokenSchema = (type: HoneyTokenType) => {
  const schema = z.object({
    name: slugSchema({ field: "Name" }),
    description: z.string().trim().max(256, "Cannot exceed 256 characters").nullish(),
    environment: z.string({ required_error: "Required" }).min(1, "Required"),
    ...CONFIGURATION_SCHEMAS[type],
    secretsMapping: z.object(
      Object.fromEntries(
        MAPPING_ITEMS[type].map((item) => [
          item.field,
          z.string().trim().min(1, `${item.name} secret name required`)
        ])
      )
    )
  });
  if (type !== HoneyTokenType.OpenAI) return schema;
  return schema.extend(OPENAI_PROJECT_SHAPE).superRefine((values, ctx) => {
    const error = getOpenAIHoneyTokenProjectError(values);
    if (error)
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: error.message, path: [error.field] });
  });
};
export const HONEY_TOKEN_STEP_FIELDS = [
  ["environment", "managedBy", "connectionId", "openaiProjectId", "newOpenAIProjectName"],
  ["secretsMapping"],
  ["name", "description"],
  []
];

export function HoneyTokenMappingFields({
  type,
  mapping,
  errors,
  onChange
}: {
  type: HoneyTokenType;
  mapping: Record<string, string>;
  errors: Record<string, string>;
  onChange: (mapping: Record<string, string>) => void;
}) {
  const defaults = defaultMapping(type);
  return (
    <Stack gap={16}>
      <FieldMapping
        legend="Honey token secret mappings"
        sourceHeader="Decoy credential"
        targetHeader="Secret name"
        targetHint={
          <InfoTip content="The name of the secret that the decoy credential will be mapped to in your project." />
        }
      >
        {MAPPING_ITEMS[type].map((item) => (
          <FieldMappingRow
            key={item.field}
            source={item.name}
            icon={item.icon}
            mono
            value={mapping[item.field]}
            placeholder={defaults[item.field]}
            error={errors[`secretsMapping.${item.field}`]}
            autoComplete="off"
            spellCheck={false}
            trailing={<Badge tone="warn">Decoy</Badge>}
            onChange={(event) => {
              onChange({ ...mapping, [item.field]: event.target.value });
            }}
          />
        ))}
      </FieldMapping>
      {errors.secretsMapping && <FieldError>{errors.secretsMapping}</FieldError>}
      <Alert tone="info">
        <Icon name="info" />
        <AlertDescription>{MAPPING_NOTES[type]}</AlertDescription>
      </Alert>
    </Stack>
  );
}

export function HoneyTokenDetailsFields({
  name,
  description,
  suggestedName,
  errors,
  onChange
}: {
  name: string;
  description: string;
  suggestedName?: string;
  errors: Record<string, string>;
  onChange: (value: { name?: string; description?: string }) => void;
}) {
  return (
    <>
      <Field label="Name" error={errors.name}>
        <Input
          autoFocus
          value={name}
          placeholder={suggestedName || "aws-canary-prod-key"}
          kbd={suggestedName && !name ? "Tab" : undefined}
          trailing={<span className={styles.warnSlot} />}
          invalid={Boolean(errors.name)}
          autoComplete="off"
          onKeyDown={(event) => {
            if (event.key !== "Tab" || event.shiftKey || name || !suggestedName) return;
            event.preventDefault();
            onChange({ name: suggestedName });
          }}
          onChange={(event) => {
            onChange({ name: event.target.value });
          }}
        />
      </Field>
      <Field label="Description" optional error={errors.description}>
        <Textarea
          value={description}
          rows={4}
          className={styles.fixedTextarea}
          placeholder="Describe where this decoy is planted and who should respond..."
          onChange={(event) => onChange({ description: event.target.value })}
        />
      </Field>
    </>
  );
}

export function useHoneyTokenAlert({
  projectId,
  environment,
  secretPath,
  saved,
  unavailable,
  enabledByDefault
}: {
  projectId: string;
  environment?: string;
  secretPath: string;
  saved?: TSavedFailureAlert;
  unavailable?: boolean;
  enabledByDefault: boolean;
}) {
  const { permission } = useProjectPermission(projectId);
  const [initial] = useState(() => ({
    enabled: saved?.enabled ?? enabledByDefault,
    channels: saved?.channels ?? [buildProjectAdminsChannel(projectId)]
  }));
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<TFieldErrors>({});
  const [rootError, setRootError] = useState<string>();
  const canManage =
    !unavailable &&
    canManageFailureAlert(permission, { environment, secretPath }, HONEY_TOKEN_TRIGGER_ALERT);
  const validate = () => {
    if (!canManage) return true;
    const result = failureAlertSchema(saved).safeParse({
      isFailureAlertEnabled: draft.enabled,
      channels: draft.channels
    });
    const next: TFieldErrors = {};
    let root: string | undefined;
    if (!result.success)
      result.error.issues.forEach(({ path, message }) => {
        const key = path.slice(1).join(".");
        if (!key) root ??= message;
        else next[key] ??= message;
      });
    setErrors(next);
    setRootError(root);
    return result.success;
  };
  return {
    draft,
    canManage,
    isDirty: JSON.stringify(draft) !== JSON.stringify(initial),
    validate,
    errors,
    rootError,
    onEnabledChange: (enabled: boolean) => {
      setDraft((current) => ({ ...current, enabled }));
      if (!enabled) {
        setErrors({});
        setRootError(undefined);
      }
    },
    onChannelsChange: (channels: TChannelForm[]) => {
      setDraft((current) => ({ ...current, channels }));
      setRootError(undefined);
    },
    onErrorsChange: setErrors
  };
}

export function HoneyTokenAlertFields({
  alert,
  projectId,
  resourceId,
  saved,
  unavailable
}: {
  alert: ReturnType<typeof useHoneyTokenAlert>;
  projectId: string;
  resourceId?: string;
  saved?: TSavedFailureAlert;
  unavailable?: boolean;
}) {
  return (
    <AlertChannelsFields
      projectId={projectId}
      resourceId={resourceId}
      alertId={saved?.id}
      canManage={alert.canManage}
      unavailable={unavailable}
      target={HONEY_TOKEN_TRIGGER_ALERT}
      enabled={alert.draft.enabled}
      channels={alert.draft.channels}
      errors={alert.errors}
      rootError={alert.rootError}
      onEnabledChange={alert.onEnabledChange}
      onChannelsChange={alert.onChannelsChange}
      onErrorsChange={alert.onErrorsChange}
    />
  );
}

function ProviderSelect({
  selected,
  onSelect
}: {
  selected: HoneyTokenType | null;
  onSelect: (type: HoneyTokenType) => void;
}) {
  return (
    <Grid min="tile" gap={12}>
      {Object.values(HoneyTokenType).map((type) => (
        <Tile
          key={type}
          layout="stacked"
          title={HONEY_TOKEN_MAP[type].name}
          description={HONEY_TOKEN_MAP[type].description}
          media={
            <Media>
              <ProviderIcon icon={HONEY_TOKEN_MAP[type].image} alt="" size="md" />
            </Media>
          }
          selected={selected === type}
          onClick={() => onSelect(type)}
        />
      ))}
    </Grid>
  );
}

type Draft = {
  environment: string;
  managedBy?: HoneyTokenManagedBy;
  connectionId: string;
  openaiProjectMode?: OpenAIHoneyTokenProjectMode;
  openaiProjectId: string;
  newOpenAIProjectName: string;
  secretsMapping: Record<string, string>;
  name: string;
  description: string;
};

type ConfigurationArgs = {
  active: boolean;
  scope: AddFlowProps["scope"];
  draft: Draft;
  setDraft: Dispatch<SetStateAction<Draft>>;
  patch: (value: Partial<Draft>) => void;
  errors: Record<string, string>;
  setErrors: (errors: Record<string, string>) => void;
  environmentField: ReactNode;
};

type HoneyTokenConfiguration = {
  content: ReactNode;
  summary?: string;
  overlays?: ReactNode;
  validate: () => Record<string, string>;
};

function useAwsConfiguration({
  draft,
  setDraft,
  patch,
  errors,
  setErrors,
  environmentField
}: ConfigurationArgs): HoneyTokenConfiguration {
  const [accountChosen, setAccountChosen] = useState(false);
  const orgId = useOrgId();
  const { permission } = useOrgPermission();
  const canSetUpAccount = permission.can(
    OrgPermissionHoneyTokenActions.Setup,
    OrgPermissionSubjects.HoneyTokens
  );
  const deployment = useV4Adapter("secrets").useHoneyTokenDeploymentOptions({
    refetchOnWindowFocus: "always"
  });
  const optionFor = (managedBy: HoneyTokenManagedBy) =>
    deployment.data?.find((option) => option.managedBy === managedBy);
  const isAvailable = (managedBy: HoneyTokenManagedBy) => {
    const option = optionFor(managedBy);
    return Boolean(option && !option.unavailableReason);
  };
  const organizationReady = isAvailable(HoneyTokenManagedBy.Organization);
  const instanceReady = isInfisicalCloud() && isAvailable(HoneyTokenManagedBy.Instance);
  useEffect(() => {
    if (!deployment.data || accountChosen) return;
    if (organizationReady)
      setDraft((current) => ({ ...current, managedBy: HoneyTokenManagedBy.Organization }));
    else if (instanceReady)
      setDraft((current) => ({ ...current, managedBy: HoneyTokenManagedBy.Instance }));
  }, [deployment.data, accountChosen, organizationReady, instanceReady]);
  let organizationDescription =
    "Ask an organization admin to connect an AWS account to use this option.";
  if (organizationReady)
    organizationDescription =
      "Decoy credentials are created in your organization's connected AWS account.";
  else if (canSetUpAccount)
    organizationDescription = "Connect your organization's AWS account to use this option.";
  const accountChoices = [
    ...(isInfisicalCloud()
      ? [
          {
            value: HoneyTokenManagedBy.Instance,
            label: "Infisical managed",
            description: isAvailable(HoneyTokenManagedBy.Instance)
              ? "Decoy credentials are created in an Infisical-managed AWS account. No setup needed."
              : "Temporarily unavailable. Contact support if this persists.",
            disabled: !isAvailable(HoneyTokenManagedBy.Instance)
          }
        ]
      : []),
    {
      value: HoneyTokenManagedBy.Organization,
      label: "Self hosted",
      description: organizationDescription,
      disabled: !organizationReady
    }
  ];
  const setupLabel =
    optionFor(HoneyTokenManagedBy.Organization)?.unavailableReason ===
    AwsHoneyTokenDeploymentUnavailableReason.StackVerificationPending
      ? "Finish AWS account setup"
      : "Connect AWS account";
  const accountError = () => {
    if (!deployment.data)
      return deployment.error
        ? "Couldn't load where this honey token can be created."
        : "Still loading where this honey token can be created. Try again in a moment.";
    if (draft.managedBy === HoneyTokenManagedBy.Organization && !organizationReady)
      return instanceReady
        ? "Finish connecting your AWS account, or choose Infisical managed."
        : "Finish connecting your AWS account to create a honey token.";
    return undefined;
  };
  const awsConfiguration = (
    <>
      {environmentField}
      <Stack gap={8}>
        <Field
          label="AWS account"
          description={
            accountChoices.find((choice) => choice.value === draft.managedBy)?.description
          }
          error={errors.managedBy}
        >
          <Select
            label="AWS account"
            placeholder="Select an AWS account..."
            options={accountChoices}
            value={draft.managedBy}
            invalid={Boolean(errors.managedBy)}
            onChange={(value) => {
              setAccountChosen(true);
              patch({ managedBy: value as HoneyTokenManagedBy });
              setErrors({});
            }}
          />
        </Field>
        {deployment.data && !organizationReady && canSetUpAccount && (
          <Inline>
            <Button asChild variant="link" size="sm" iconRight="external">
              <a
                href={`/organizations/${orgId}/projects/secret-management/product-settings`}
                target="_blank"
                rel="noopener noreferrer"
              >
                {setupLabel}
              </a>
            </Button>
          </Inline>
        )}
        {Boolean(deployment.error) && !deployment.data && (
          <Inline>
            <Button
              type="button"
              variant="outline"
              size="sm"
              icon="sync"
              onClick={() => deployment.refetch()}
            >
              Retry
            </Button>
          </Inline>
        )}
      </Stack>
    </>
  );
  return {
    content: awsConfiguration,
    validate: (): Record<string, string> => {
      const message = accountError();
      return message ? { managedBy: message } : {};
    }
  };
}

const UNSELECTED_OPENAI_PROJECT = {
  openaiProjectMode: undefined,
  openaiProjectId: "",
  newOpenAIProjectName: DEFAULT_OPENAI_HONEY_TOKEN_PROJECT_NAME
};

function useOpenAIConfiguration({
  active,
  scope,
  draft,
  setDraft,
  patch,
  errors,
  setErrors,
  environmentField
}: ConfigurationArgs): HoneyTokenConfiguration {
  const availableConnections = useV4Adapter("secrets").useAvailableConnections(
    active ? [AppConnection.OpenAI] : [],
    scope.project
  );
  const createConnection = useOrgConnectionCreateAction({
    app: active ? AppConnection.OpenAI : undefined,
    onCreated: (connection) => {
      patch({ connectionId: connection.id, ...UNSELECTED_OPENAI_PROJECT });
      setErrors({});
    }
  });
  // The backend only accepts organization connections for honey tokens.
  const openaiConnections = [...availableConnections.connections, ...createConnection.created]
    .filter((connection) => !connection.projectId)
    .filter(
      (connection, index, all) => all.findIndex((entry) => entry.id === connection.id) === index
    );
  const openaiProjectsQuery = useV4Adapter("secrets").useOpenAIHoneyTokenProjects({
    projectId: scope.project,
    connectionId: draft.connectionId,
    enabled: active && Boolean(draft.connectionId)
  });
  const openaiProjects = openaiProjectsQuery.data ?? [];
  const hasLoadedProjects = Boolean(openaiProjectsQuery.data);
  // A connection with no honey token projects yet can only start a new one.
  useEffect(() => {
    if (!active || !draft.connectionId || !hasLoadedProjects || draft.openaiProjectMode) return;
    setDraft((current) => ({
      ...current,
      openaiProjectMode: openaiProjects.length
        ? OpenAIHoneyTokenProjectMode.Existing
        : OpenAIHoneyTokenProjectMode.New
    }));
  }, [
    active,
    draft.connectionId,
    hasLoadedProjects,
    openaiProjects.length,
    draft.openaiProjectMode
  ]);
  const isNewProject = draft.openaiProjectMode === OpenAIHoneyTokenProjectMode.New;
  const selectedProjectName = openaiProjects.find(
    (project) => project.id === draft.openaiProjectId
  )?.name;
  const projectField = isNewProject ? (
    <Stack gap={8}>
      <Field
        label="New OpenAI project"
        name="newOpenAIProjectName"
        description="Infisical creates this project with the honey token and sets every rate limit in it to 0, so decoy keys can't run models. OpenAI projects can't be deleted, only archived."
        error={errors.newOpenAIProjectName}
      >
        <Input
          value={draft.newOpenAIProjectName}
          maxLength={OPENAI_HONEY_TOKEN_PROJECT_NAME_MAX_LENGTH}
          autoComplete="off"
          invalid={Boolean(errors.newOpenAIProjectName)}
          onChange={(event) => {
            patch({ newOpenAIProjectName: event.target.value });
            setErrors({});
          }}
        />
      </Field>
      {openaiProjects.length > 0 && (
        <Inline>
          <Button
            type="button"
            variant="link"
            size="sm"
            onClick={() => {
              patch({ openaiProjectMode: OpenAIHoneyTokenProjectMode.Existing });
              setErrors({});
            }}
          >
            Use an existing project instead
          </Button>
        </Inline>
      )}
    </Stack>
  ) : (
    <Field
      label="OpenAI project"
      description="Only projects that honey tokens already use with this connection are listed. To use another, create a new project with this honey token."
      error={errors.openaiProjectId}
    >
      <Combobox
        label="OpenAI project"
        options={openaiProjects.map((project) => ({
          value: project.id,
          label: project.name,
          description: project.id
        }))}
        value={draft.openaiProjectId}
        selectedLabel={selectedProjectName}
        placeholder={draft.connectionId ? "Select project..." : "Select a connection first"}
        emptyText="No honey token projects for this connection yet."
        disabledReason={draft.connectionId ? undefined : "Select an OpenAI connection first"}
        loading={Boolean(draft.connectionId) && openaiProjectsQuery.isPending}
        invalid={Boolean(errors.openaiProjectId)}
        footer={
          draft.connectionId ? (
            <ComboboxFooterAction
              icon="plus"
              onClick={() => {
                patch({
                  openaiProjectMode: OpenAIHoneyTokenProjectMode.New,
                  openaiProjectId: ""
                });
                setErrors({});
              }}
            >
              Create a new project
            </ComboboxFooterAction>
          ) : undefined
        }
        onValueChange={(openaiProjectId) => {
          patch({ openaiProjectMode: OpenAIHoneyTokenProjectMode.Existing, openaiProjectId });
          setErrors({});
        }}
      />
    </Field>
  );
  const openaiConfiguration = (
    <>
      {environmentField}
      <Field
        label="OpenAI connection"
        description="An organization connection with an OpenAI admin API key."
        error={errors.connectionId}
      >
        <Combobox
          label="OpenAI connection"
          options={openaiConnections.map((connection) => ({
            value: connection.id,
            label: connection.name
          }))}
          value={draft.connectionId}
          selectedLabel={
            openaiConnections.find((connection) => connection.id === draft.connectionId)?.name
          }
          placeholder="Select connection..."
          emptyText="No organization OpenAI connections yet."
          loading={availableConnections.isPending}
          invalid={Boolean(errors.connectionId)}
          footer={createConnection.footer}
          onValueChange={(connectionId) => {
            patch(
              connectionId === draft.connectionId
                ? { connectionId }
                : { connectionId, ...UNSELECTED_OPENAI_PROJECT }
            );
            setErrors({});
          }}
        />
      </Field>
      {projectField}
    </>
  );
  return {
    content: openaiConfiguration,
    summary: isNewProject
      ? `New project: ${draft.newOpenAIProjectName.trim()}`
      : (selectedProjectName ?? (draft.openaiProjectId || undefined)),
    overlays: createConnection.sheet,
    validate: () => ({})
  };
}

export function CreateHoneyTokenFlow({
  open,
  onOpenChange,
  scope,
  resources,
  onCreate
}: AddFlowProps) {
  const [type, setType] = useState<HoneyTokenType | null>(null);
  const [draft, setDraft] = useState<Draft>({
    environment: "",
    connectionId: "",
    ...UNSELECTED_OPENAI_PROJECT,
    secretsMapping: {},
    name: "",
    description: ""
  });
  const [choosingProvider, setChoosingProvider] = useState(true);
  const [step, setStep] = useState(0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [dirty, setDirty] = useState(false);
  const closing = useRef(false);
  const created = useRef(false);
  const patch = (value: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...value }));
    setDirty(true);
  };
  const createBlock = useCreateBlock(
    scope.project,
    ProjectPermissionSub.HoneyTokens,
    ProjectPermissionHoneyTokenActions.Create,
    draft.environment ? [draft.environment] : scope.environments.map((entry) => entry.value),
    scope.path,
    "create honey tokens here"
  );
  const alert = useHoneyTokenAlert({
    projectId: scope.project,
    environment: draft.environment || undefined,
    secretPath: scope.path,
    enabledByDefault: true
  });
  const environmentField = (
    <Field label="Environment" error={errors.environment}>
      <Combobox
        label="Environment"
        options={environmentOptions(scope.environments)}
        value={draft.environment}
        placeholder="Select an environment..."
        invalid={Boolean(errors.environment)}
        onValueChange={(environment) => {
          patch({ environment });
          setErrors({});
        }}
      />
    </Field>
  );
  const configurationArgs = {
    scope,
    draft,
    setDraft,
    patch,
    errors,
    setErrors,
    environmentField
  };
  const configurations: Record<HoneyTokenType, HoneyTokenConfiguration> = {
    [HoneyTokenType.AWS]: useAwsConfiguration({
      ...configurationArgs,
      active: type === HoneyTokenType.AWS
    }),
    [HoneyTokenType.OpenAI]: useOpenAIConfiguration({
      ...configurationArgs,
      active: type === HoneyTokenType.OpenAI
    })
  };
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: dirty || alert.isDirty,
    onDiscard: () => onOpenChange(false)
  });
  const suggestedName =
    type && draft.environment
      ? slugify(`${HONEY_TOKEN_MAP[type].name} honey token ${draft.environment}`, {
          lowercase: true,
          decamelize: false
        })
          .slice(0, 64)
          .replace(/-+$/, "")
      : "";
  const select = (next: HoneyTokenType) => {
    if (next !== type)
      setDraft((current) => ({
        ...current,
        connectionId: "",
        ...UNSELECTED_OPENAI_PROJECT,
        secretsMapping: defaultMapping(next)
      }));
    setType(next);
    setChoosingProvider(false);
    setErrors({});
    setStep(0);
  };
  const backToProviders = () => {
    setChoosingProvider(true);
    setErrors({});
  };
  const chosen = choosingProvider ? null : type;

  const validate = (formType: HoneyTokenType, index: number) => {
    const parsed = honeyTokenSchema(formType).safeParse(draft);
    const issues: Record<string, string> = {};
    if (!parsed.success)
      parsed.error.issues.forEach((issue) => {
        const key = issue.path.join(".");
        if (HONEY_TOKEN_STEP_FIELDS[index].includes(String(issue.path[0])) && !issues[key])
          issues[key] = issue.message;
      });
    setErrors(issues);
    return Object.keys(issues).length === 0;
  };
  const checkMapping = () => {
    const values = Object.values(draft.secretsMapping).map((value) => value.trim());
    if (new Set(values).size !== values.length) {
      setErrors({ secretsMapping: "Secret mapping names must be unique." });
      return false;
    }
    const existing = new Set(
      secretsAt(resources, scope.project, draft.environment, scope.path).map(
        (secret) => secret.name
      )
    );
    const conflicts = values.filter((value) => existing.has(value));
    if (conflicts.length) {
      setErrors({
        secretsMapping: `The following secrets already exist in this path: ${conflicts.join(", ")}`
      });
      return false;
    }
    return true;
  };
  const submit = async (formType: HoneyTokenType) => {
    const name = draft.name.trim();
    const mapped = mappedKeysOf(formType, draft.secretsMapping);
    const at = { project: scope.project, environment: draft.environment, path: scope.path };
    const providerName = HONEY_TOKEN_MAP[formType].name;
    created.current = await onCreate(
      [
        {
          ...at,
          kind: "honey",
          name,
          provider: providerName,
          type: formType,
          ...buildHoneyTokenConfig(formType, draft),
          status: "active",
          description: draft.description.trim(),
          mappedKeys: mapped,
          triggerAlertChannels:
            alert.canManage && alert.draft.enabled ? alert.draft.channels : undefined
        },
        ...mapped.map((key) => ({
          ...at,
          kind: "secret" as const,
          name: key,
          value: {
            status: "present" as const,
            value: `fake-decoy-${key.toLowerCase().replace(/_/g, "-")}`
          },
          comment: "",
          tags: [],
          metadata: [],
          version: 1,
          honeyToken: true
        }))
      ],
      {
        title: `Successfully created ${providerName} Honey Token`
      }
    );
    return created.current;
  };
  const validateStep = (formType: HoneyTokenType, index: number) => {
    if (!validate(formType, index)) return false;
    if (index === 0) {
      const providerErrors = configurations[formType].validate();
      if (Object.keys(providerErrors).length) {
        setErrors(providerErrors);
        return false;
      }
    }
    return index !== 1 || checkMapping();
  };

  const formSteps = type
    ? [
        {
          title: HONEY_TOKEN_STEPS[0].name,
          heading: HONEY_TOKEN_STEPS[0].title,
          summary: configurations[type].summary,
          validate: () => validateStep(type, 0),
          content: configurations[type].content
        },
        {
          title: HONEY_TOKEN_STEPS[1].name,
          heading: HONEY_TOKEN_STEPS[1].title,
          validate: () => validateStep(type, 1),
          content: (
            <HoneyTokenMappingFields
              type={type}
              mapping={draft.secretsMapping}
              errors={errors}
              onChange={(secretsMapping) => {
                patch({ secretsMapping });
                setErrors({});
              }}
            />
          )
        },
        {
          title: HONEY_TOKEN_STEPS[2].name,
          heading: HONEY_TOKEN_STEPS[2].title,
          validate: () => validateStep(type, 2),
          content: (
            <HoneyTokenDetailsFields
              name={draft.name}
              description={draft.description}
              suggestedName={suggestedName}
              errors={errors}
              onChange={(value) => {
                patch(value);
                if (value.name !== undefined) setErrors({});
              }}
            />
          )
        },
        {
          title: HONEY_TOKEN_STEPS[3].name,
          heading: HONEY_TOKEN_STEPS[3].title,
          validate: alert.validate,
          disabledReason: createBlock,
          content: <HoneyTokenAlertFields alert={alert} projectId={scope.project} />
        }
      ]
    : [];

  return (
    <>
      <MultiStep
        variant="sheet"
        completeVariant="accent"
        layout="aside"
        open={open}
        onCancel={() => {
          // MultiStep resets to the first step before asking to close; keep the step if the discard is cancelled.
          closing.current = true;
        }}
        onOpenChange={(next) => {
          closing.current = false;
          if (next) return;
          if (created.current) onOpenChange(false);
          else requestDiscard();
        }}
        step={chosen ? step : 0}
        onStepChange={(next) => {
          if (closing.current) return;
          setErrors({});
          setStep(next);
        }}
        media={
          chosen ? (
            <PickerBackTitle label="Choose another provider" onBack={backToProviders}>
              <ProviderLogo image={HONEY_TOKEN_MAP[chosen].image} size={32} />
            </PickerBackTitle>
          ) : undefined
        }
        title={
          chosen ? `${HONEY_TOKEN_MAP[chosen].name} honey token` : "Choose a honey token provider"
        }
        badges={<DocumentationLink href={HONEY_TOKEN_DOCS_URL} subject="honey tokens" />}
        description={
          chosen
            ? FLOW_DESCRIPTIONS[chosen]
            : "Choose the provider whose decoy credential this honey token plants."
        }
        completeLabel="Create honey token"
        onComplete={() => (chosen ? submit(chosen) : false)}
        // The provider picker is not a wizard step: it is the only step until a provider is chosen, and the
        // header's back control returns to it.
        steps={
          chosen
            ? formSteps
            : [
                {
                  title: "Provider",
                  footer: false,
                  content: <ProviderSelect selected={type} onSelect={select} />
                }
              ]
        }
      />
      {Object.entries(configurations).map(([key, configuration]) => (
        <Fragment key={key}>{configuration.overlays}</Fragment>
      ))}
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
}
