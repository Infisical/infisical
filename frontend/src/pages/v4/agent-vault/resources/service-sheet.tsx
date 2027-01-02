import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  DiscardChangesAlertDialog
} from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, InlineGrow, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { MultiSelect } from "@infisical/cipher/ui/multi-select";
import { MultiStep, type MultiStepStep } from "@infisical/cipher/ui/multi-step";
import { Select } from "@infisical/cipher/ui/select";
import { Separator } from "@infisical/cipher/ui/separator";
import { Switch } from "@infisical/cipher/ui/switch";
import { TagsInput } from "@infisical/cipher/ui/tags-input";
import { SmallText } from "@infisical/cipher/ui/text";
import { Textarea } from "@infisical/cipher/ui/textarea";
import axios from "axios";

import { buildHookNarrowing, listNames } from "@app/components/agent-vault/hooks/hookSchema";
import {
  buildCreateServiceRequest,
  buildUpdateServiceRequest,
  membersClearedNotice,
  type TMembersClearedNotice
} from "@app/components/agent-vault/service-sheet/serviceRequest";
import {
  buildServiceSchema,
  credentialLabel,
  defaultNativePorts,
  hasDatabase,
  hasTls,
  HTTP_CREDENTIAL_TYPES,
  HTTP_METHODS,
  isAllMethods,
  isCredentialMemberProvided,
  isOAuthSettingsCredential,
  isOAuthAuthorizationMissing,
  isOAuthAuthorizationRejected,
  isOAuthVariableCredential,
  MCP_SERVICE_STEP_FIELDS,
  McpToolScope,
  NATIVE_CREDENTIAL_TYPES,
  NATIVE_SERVICE_STEP_FIELDS,
  OAUTH_OWN_APP_REQUIRED_ERROR,
  oauthStatusLabel,
  SERVICE_STEP_FIELDS,
  SERVICE_TYPE_LABELS,
  serviceKindOf,
  ServiceStep,
  serviceHookDraftOf,
  storedMemberFields,
  storedOAuthVariableKey,
  type TServiceForm,
  TRANSPORT_LABELS,
  UNCHANGED_SECRET
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import { AgentVaultHooksUpgradeIntent } from "@app/components/license/UpgradeGate/upgrade-intents";
import {
  ProjectPermissionAgentVaultHookActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  buildResponseMasking,
  responseMaskingSummary
} from "@app/helpers/agentVaultResponseMasking";
import {
  type AgentVaultTemplate,
  guessServiceTypeForRequest
} from "@app/helpers/agentVaultTemplates";
import { findVariableReferences, VARIABLE_KEY_RE } from "@app/helpers/agentVaultVariables";
import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultServiceType,
  AgentVaultVariableReferenceField,
  AgentVaultVariableScope,
  AgentVaultVariableType,
  isNativeServiceType,
  type TAgentVaultNativeServiceType
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultMemberProvidedField,
  TAgentVaultService
} from "@app/hooks/api/agentVault/types";
import { ApiErrorTypes, type TApiErrors } from "@app/hooks/api/types";
import { useDebounce } from "@app/hooks/useDebounce";
import { ProviderLabel } from "@app/pages/v4/components/provider-label";

import { useOrgId, useProjectPermission } from "../../access/permissions";
import { failed, readableFailure, saved, toast } from "../../access/toast";
import { useMultiStepClose } from "../../components/use-multi-step-close";
import { useV4Adapter } from "../../data/adapters";
import { useUpgradeGate } from "../../license";
import { NATIVE_SERVICE_META } from "./agent-vault-utils";
import { HookFormSheet } from "./hooks";
import { serverMessage } from "./oauth";
import {
  blankFormOf,
  formFromService,
  formFromRequest,
  formFromTemplate,
  storedVariableKeys,
  type TServiceErrors,
  type TServiceFormApi
} from "./service-form";
import { GitHubCredentialFields } from "./service-github";
import { CustomHeaderFields, SubstitutionFields } from "./service-headers";
import { MaskingFields } from "./service-masking";
import { ServiceOAuthSignIn } from "./service-oauth-settings";
import { OAuthVariableField } from "./service-oauth-variable";
import { ServiceTemplatePicker } from "./service-templates";
import { McpToolsFields, type TLoadedMcpTools } from "./service-tools";
import { StoredSecretInput, StoredVariableKeys } from "./variable-input";

const STEP_FIELDS = {
  http: SERVICE_STEP_FIELDS,
  mcp: MCP_SERVICE_STEP_FIELDS,
  native: NATIVE_SERVICE_STEP_FIELDS
};

const NO_KEYS: ReadonlySet<string> = new Set();

enum OAuthSource {
  ConnectHere = "connect-here",
  Variable = "variable"
}

const OAUTH_SOURCE_OPTIONS = [
  { value: OAuthSource.ConnectHere, label: "Connect here" },
  { value: OAuthSource.Variable, label: "Use an OAuth variable" }
];

const MEMBER_FIELDS_OF_TYPE: Record<AgentVaultCredentialType, TAgentVaultMemberProvidedField[]> = {
  [AgentVaultCredentialType.GitHubApp]: [],
  [AgentVaultCredentialType.Bearer]: [AgentVaultVariableReferenceField.CredentialValue],
  [AgentVaultCredentialType.Basic]: [
    AgentVaultVariableReferenceField.CredentialUsername,
    AgentVaultVariableReferenceField.CredentialValue
  ],
  [AgentVaultCredentialType.Passthrough]: [],
  [AgentVaultCredentialType.OAuth]: [AgentVaultVariableReferenceField.CredentialValue],
  [AgentVaultCredentialType.SshKey]: []
};

const NATIVE_FIELD_OF_CONFIG_ERROR: [string, keyof TServiceForm][] = [
  ["'host'", "host"],
  ["'port'", "port"],
  ["'nativePort'", "nativePort"],
  ["'database'", "database"],
  ["'tls.ca'", "tlsCa"]
];

const NATIVE_NAME_PLACEHOLDERS: Record<TAgentVaultNativeServiceType, string> = {
  [AgentVaultServiceType.Postgres]: "orders-db",
  [AgentVaultServiceType.Mysql]: "orders-db",
  [AgentVaultServiceType.Cockroachdb]: "orders-db",
  [AgentVaultServiceType.Clickhouse]: "events-db",
  [AgentVaultServiceType.Redis]: "sessions-cache",
  [AgentVaultServiceType.Ssh]: "build-server"
};

// The server keeps a completed authorization for 10 minutes. Expiring it here a little early covers the poll that
// delivered it, so the sheet never offers one the server has already dropped.
const OAUTH_AUTHORIZATION_LIFETIME_MS = (10 * 60 - 30) * 1000;
const HOOK_PICKER_LIMIT = 100;
const OAUTH_AUTHORIZATION_EXPIRED_MESSAGE =
  "This authorization expired before the service was saved. Authorize again.";

const storedMemberProvided = (service: TAgentVaultService, field: TAgentVaultMemberProvidedField) =>
  storedMemberFields(service).includes(field);

// A successful save consumes the authorization and a failed one restores it, so these refusals mean it expired,
// another save used it, or it can't be used for this service. Only authorizing again gets past any of them.
const rejectedAuthorizationMessage = (error: unknown) => {
  if (!axios.isAxiosError<{ message?: unknown }>(error)) return null;
  const status = error.response?.status;
  const message = error.response?.data?.message;
  if (typeof message !== "string") return null;
  const isRejected =
    (status === 400 && message.startsWith("This authorization ")) ||
    (status === 404 && message.startsWith("Authorization with ID")) ||
    (status === 409 && message.includes("already used by another save"));
  return isRejected ? message : null;
};

const isMemberOAuthSetupError = (error: unknown) =>
  axios.isAxiosError<{ details?: { oauthSetup?: unknown } }>(error) &&
  error.response?.status === 400 &&
  error.response.data?.details?.oauthSetup === true;

const isRegistrationRequired = (error: unknown) =>
  axios.isAxiosError<{ details?: { registrationRequired?: unknown } }>(error) &&
  error.response?.data?.details?.registrationRequired === true;

export const ServiceSheet = ({
  projectId,
  accessBundleId,
  service,
  request,
  initialTemplate,
  onOpenChange
}: {
  projectId: string;
  accessBundleId?: string;
  service?: TAgentVaultService;
  request?: { host: string; path?: string };
  /** Opens past the template step with this one picked. The step stays, so going back can pick another. */
  initialTemplate?: AgentVaultTemplate;
  onOpenChange: (open: boolean) => void;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const create = resources.useCreateService(projectId);
  const update = resources.useUpdateService(projectId);
  const { permission } = useProjectPermission(projectId);
  const canReadHooks = permission.can(
    ProjectPermissionAgentVaultHookActions.Read,
    ProjectPermissionSub.AgentVaultHooks
  );
  const canCreateHooks = permission.can(
    ProjectPermissionAgentVaultHookActions.Create,
    ProjectPermissionSub.AgentVaultHooks
  );
  const canEditHooks = permission.can(
    ProjectPermissionAgentVaultHookActions.Edit,
    ProjectPermissionSub.AgentVaultHooks
  );
  const [hookSearch, setHookSearch] = useState("");
  const [debouncedHookSearch] = useDebounce(hookSearch);
  const savedHooks = resources.useHooks(
    projectId,
    { search: debouncedHookSearch.trim() || undefined, limit: HOOK_PICKER_LIMIT },
    { enabled: canReadHooks }
  );
  const [isEditingHook, setIsEditingHook] = useState(false);
  const [creatingHook, setCreatingHook] = useState<{
    query: string;
    complete: (option: { value: string; label: string }) => void;
  } | null>(null);
  const orgId = useOrgId();
  const { data: subscription } = useV4Adapter("shell").useSubscription(orgId);
  const isHooksOnPlan = subscription?.agentVaultHooks !== false;
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const isCreate = !service;
  const fromRequest = isCreate ? request : undefined;
  const [prefilled] = useState(
    () =>
      fromRequest &&
      formFromRequest(
        guessServiceTypeForRequest(fromRequest.host, fromRequest.path),
        fromRequest.host,
        fromRequest.path
      )
  );
  const initial = useMemo(() => {
    if (service) return formFromService(service);
    return prefilled ? prefilled.form : blankFormOf(AgentVaultServiceType.Http);
  }, [service, prefilled]);
  const [startingForm] = useState(() =>
    isCreate && initialTemplate
      ? formFromTemplate(initialTemplate, initialTemplate.serviceType)
      : null
  );
  const [form, setForm] = useState<TServiceForm>(startingForm ?? initial);
  const [errors, setErrors] = useState<TServiceErrors>({});
  const [step, setStep] = useState(startingForm ? 1 : 0);
  const [template, setTemplate] = useState<AgentVaultTemplate | null>(
    prefilled?.template ?? initialTemplate ?? null
  );
  const [picked, setPicked] = useState(!isCreate || Boolean(prefilled) || Boolean(startingForm));
  const [pickedForm, setPickedForm] = useState<TServiceForm | null>(startingForm);
  const [leavingTemplate, setLeavingTemplate] = useState(false);
  const [switchingTo, setSwitchingTo] = useState<AgentVaultServiceType | null>(null);
  const hasTemplateStep = isCreate && !prefilled;
  const [discarding, setDiscarding] = useState(false);
  const [notice, setNotice] = useState<TMembersClearedNotice | null>(null);
  const [saving, setSaving] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [loadedTools, setLoadedTools] = useState<TLoadedMcpTools | null>(null);
  const completed = useRef(false);

  const selectedHook = resources.useHook(projectId, canReadHooks ? (form.hook.hookId ?? "") : "");
  const otherHookServices =
    selectedHook.data?.id === form.hook.hookId
      ? selectedHook.data.usedBy.filter((entry) => entry.id !== service?.id)
      : [];

  const kind = serviceKindOf(form.serviceType);
  const isMcp = kind === "mcp";
  const nativeType = isNativeServiceType(form.serviceType) ? form.serviceType : null;
  const isClickhouse = form.serviceType === AgentVaultServiceType.Clickhouse;
  const isMemberProvided = isCredentialMemberProvided(form);

  const referencedKeys = useMemo(() => {
    const texts = [
      form.secret,
      form.username,
      ...form.customHeaders.map((header) => header.value),
      ...form.substitutions.map((substitution) => substitution.value)
    ];
    const keys = texts.flatMap((text) =>
      text && text !== UNCHANGED_SECRET ? findVariableReferences(text) : []
    );
    return [...new Set(keys.filter((key) => VARIABLE_KEY_RE.test(key)))].sort().join(",");
  }, [form.secret, form.username, form.customHeaders, form.substitutions]);
  const [debouncedKeys] = useDebounce(referencedKeys, 300);
  const { missing, ofOtherType: oauthKeys } = resources.useVariableKeyStatus(
    projectId,
    debouncedKeys ? debouncedKeys.split(",") : [],
    { type: AgentVaultVariableType.Text }
  );
  // Only a project that already has an OAuth variable can still pick one. A service that uses one keeps it.
  const { data: oauthVariables } = resources.useVariables(
    projectId,
    { scope: AgentVaultVariableScope.Global, type: AgentVaultVariableType.OAuth, limit: 1 },
    { enabled: form.credentialType === AgentVaultCredentialType.OAuth }
  );
  const canPickOAuthVariable = (oauthVariables?.totalCount ?? 0) > 0 || form.oauthUsesVariable;
  const schema = useMemo(
    () =>
      buildServiceSchema(
        service,
        () => missing ?? NO_KEYS,
        () => oauthKeys ?? NO_KEYS
      ),
    [service, missing, oauthKeys]
  );

  // Renaming the hook from Edit hook changes the name the form holds, but not the service.
  const comparable = (value: TServiceForm | null) =>
    value && JSON.stringify({ ...value, hook: { ...value.hook, hookName: "" } });
  const dirty = comparable(form) !== comparable(hasTemplateStep && picked ? pickedForm : initial);

  const set = useCallback(<K extends keyof TServiceForm>(key: K, value: TServiceForm[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: undefined }));
  }, []);
  const patch = useCallback((values: Partial<TServiceForm>) => {
    setForm((current) => ({ ...current, ...values }));
    setErrors((current) => {
      const next = { ...current };
      Object.keys(values).forEach((key) => {
        next[key] = undefined;
      });
      return next;
    });
  }, []);
  const err = (key: string) => errors[key];
  // A port still at the default for the old TLS setting moves to the new one's; one the admin typed is kept.
  const switchTls = (enabled: boolean) => {
    const moved: Partial<TServiceForm> = {};
    if (nativeType) {
      const before = defaultNativePorts(nativeType, !enabled);
      const after = defaultNativePorts(nativeType, enabled);
      (["port", "nativePort"] as const).forEach((name) => {
        if (before[name] && form[name].trim() === before[name]) moved[name] = after[name];
      });
    }
    patch({ tlsEnabled: enabled, ...moved });
  };
  const api: TServiceFormApi = {
    form,
    set,
    patch,
    err,
    setErrors,
    storedKeys: (field, rowId) => storedVariableKeys(service, field, rowId)
  };

  const formRef = useRef(form);
  useEffect(() => {
    formRef.current = form;
  });

  useEffect(() => {
    if (!form.oauthAuthorizationId) return undefined;
    const timeout = window.setTimeout(() => {
      const isOAuth = formRef.current.credentialType === AgentVaultCredentialType.OAuth;
      setForm((current) => ({
        ...current,
        oauthAuthorizationId: "",
        oauthAuthorizationRejection: isOAuth
          ? OAUTH_AUTHORIZATION_EXPIRED_MESSAGE
          : current.oauthAuthorizationRejection
      }));
      if (isOAuth)
        setErrors((current) => ({
          ...current,
          oauthAuthorizationId: OAUTH_AUTHORIZATION_EXPIRED_MESSAGE
        }));
    }, OAUTH_AUTHORIZATION_LIFETIME_MS);
    return () => window.clearTimeout(timeout);
  }, [form.oauthAuthorizationId]);

  const memberProvides = (field: TAgentVaultMemberProvidedField) =>
    form.memberProvidedFields.includes(field);
  const toggleMemberProvided = (field: TAgentVaultMemberProvidedField, checked: boolean) => {
    const hasStoredValue =
      service?.credential.type === form.credentialType && !storedMemberProvided(service, field);
    patch({
      memberProvidedFields: checked
        ? [...form.memberProvidedFields, field]
        : form.memberProvidedFields.filter((entry) => entry !== field),
      [field === AgentVaultVariableReferenceField.CredentialUsername ? "username" : "secret"]:
        !checked && hasStoredValue ? UNCHANGED_SECRET : ""
    });
  };

  const selectCredentialType = (type: AgentVaultCredentialType) => {
    if (type === form.credentialType) return;
    const stored = service?.credential.type === type ? formFromService(service) : null;
    setForm((current) => ({
      ...current,
      credentialType: type,
      secret: stored ? stored.secret : "",
      username: stored ? stored.username : "",
      memberProvidedFields: (() => {
        if (isOAuthVariableCredential({ ...current, credentialType: type })) return [];
        if (stored && service) return storedMemberFields(service);
        return current.memberProvidedFields.filter((field) =>
          MEMBER_FIELDS_OF_TYPE[type].includes(field)
        );
      })()
    }));
    setErrors({});
  };

  const selectOAuthSource = (source: OAuthSource) => {
    const usesVariable = source === OAuthSource.Variable;
    if (usesVariable === form.oauthUsesVariable) return;
    patch({
      oauthUsesVariable: usesVariable,
      ...(usesVariable && { memberProvidedFields: [] })
    });
    setErrors({});
  };

  const isGitHub = form.credentialType === AgentVaultCredentialType.GitHubApp;
  const gitHubInstallation = resources.useGitHubInstallation(
    projectId,
    isGitHub ? (form.githubCredential?.connectionId ?? "") : "",
    orgId
  );
  const showHook = canReadHooks && (!isGitHub || Boolean(form.hook.hookId));
  const stepKeys = [
    ...(hasTemplateStep ? [ServiceStep.Template] : []),
    ServiceStep.Details,
    ServiceStep.Credential,
    ...(isMcp ? [ServiceStep.Tools] : []),
    ...(nativeType ? [] : [ServiceStep.Masking]),
    ...(showHook ? [ServiceStep.Hook] : []),
    ServiceStep.Review
  ];
  const goTo = (key: ServiceStep) => {
    const index = stepKeys.indexOf(key);
    if (index !== -1) setStep(index);
  };

  const validateStep = (stepKey: ServiceStep) => {
    const fields = new Set<string>(STEP_FIELDS[kind][stepKey]);
    const result = schema.safeParse(form);
    const next: TServiceErrors = {};
    if (!result.success)
      result.error.issues.forEach((issue) => {
        if (!fields.has(String(issue.path[0]))) return;
        const key = issue.path.join(".");
        next[key] = next[key] ?? issue.message;
      });
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const close = () => {
    completed.current = false;
    onOpenChange(false);
  };

  // Returns false when the refusal belongs to a field, which then shows it on the step that holds it.
  const showSaveError = (error: unknown) => {
    const response = axios.isAxiosError(error)
      ? (error.response?.data as TApiErrors | undefined)
      : undefined;
    const isBadRequest = response?.error === ApiErrorTypes.BadRequestError;
    const message = isBadRequest && typeof response.message === "string" ? response.message : "";

    if (isBadRequest && (response.details as { field?: string } | undefined)?.field === "name") {
      setErrors({ name: message });
      goTo(ServiceStep.Details);
      return false;
    }
    if (isBadRequest && message.includes("already covers")) {
      setErrors({ [isMcp ? "serverUrl" : "hosts"]: message });
      goTo(ServiceStep.Details);
      return false;
    }

    const isMemberOAuthSave = isOAuthSettingsCredential(form) && isMemberProvided;
    const isOwnAppRequired = isMemberOAuthSave && isRegistrationRequired(error);
    const memberSetupError =
      isOwnAppRequired || (isMemberOAuthSave && isMemberOAuthSetupError(error))
        ? serverMessage(error)
        : null;
    if (memberSetupError) {
      setErrors({
        oauthAuthorizationId: memberSetupError,
        ...(isOwnAppRequired && { [OAUTH_OWN_APP_REQUIRED_ERROR]: "true" })
      });
      goTo(ServiceStep.Credential);
      return false;
    }

    if (
      isOAuthVariableCredential(form) &&
      isBadRequest &&
      (response.details as { field?: string } | undefined)?.field === "credential.variable"
    ) {
      setErrors({ oauthVariableKey: message });
      goTo(ServiceStep.Credential);
      return false;
    }

    const refusedField = isBadRequest
      ? ((response.details as { field?: string } | undefined)?.field ?? "")
      : "";
    const refusedSetting = refusedField.startsWith("credential.")
      ? refusedField.slice("credential.".length)
      : "";
    if (isOAuthSettingsCredential(form) && refusedSetting in form.oauthSettings) {
      setErrors({ [`oauthSettings.${refusedSetting}`]: message });
      goTo(ServiceStep.Credential);
      return false;
    }

    const rejection =
      form.credentialType === AgentVaultCredentialType.OAuth && !form.oauthUsesVariable
        ? rejectedAuthorizationMessage(error)
        : null;
    if (rejection) {
      patch({ oauthAuthorizationId: "", oauthAuthorizationRejection: rejection });
      setErrors({ oauthAuthorizationId: rejection });
      goTo(ServiceStep.Credential);
      return false;
    }

    if (isBadRequest && message.includes("needs a username")) {
      setErrors({ username: message });
      goTo(ServiceStep.Credential);
      return false;
    }

    if (
      isBadRequest &&
      form.serviceType === AgentVaultServiceType.Redis &&
      message.includes("needs a password")
    ) {
      setErrors({ secret: message });
      goTo(ServiceStep.Credential);
      return false;
    }

    const nativeField =
      isBadRequest && nativeType
        ? NATIVE_FIELD_OF_CONFIG_ERROR.find(([prefix]) => message.startsWith(`${prefix}: `))
        : undefined;
    if (nativeField) {
      const [prefix, field] = nativeField;
      setErrors({ [field]: message.slice(prefix.length + 2) });
      goTo(ServiceStep.Details);
      return false;
    }

    if (response?.error === ApiErrorTypes.ValidationError) {
      const STEP_OF_FIELD: Record<string, ServiceStep> = {
        name: ServiceStep.Details,
        description: ServiceStep.Details,
        hostPattern: ServiceStep.Details,
        serverUrl: ServiceStep.Details,
        transport: ServiceStep.Details,
        host: ServiceStep.Details,
        port: ServiceStep.Details,
        nativePort: ServiceStep.Details,
        database: ServiceStep.Details,
        tls: ServiceStep.Details,
        allowedMethods: ServiceStep.Details,
        allowedPathPrefixes: ServiceStep.Details,
        allowedTools: ServiceStep.Tools,
        credential: ServiceStep.Credential,
        customHeaders: ServiceStep.Credential,
        substitutions: ServiceStep.Credential,
        responseMasking: ServiceStep.Masking
      };
      const FORM_FIELD_OF: Record<string, keyof TServiceForm> = {
        hostPattern: isMcp ? "serverUrl" : "hosts",
        allowedMethods: "methods",
        allowedPathPrefixes: "pathPrefixes",
        tls: "tlsCa",
        credential: (() => {
          if (isGitHub) return "githubCredential";
          if (isOAuthVariableCredential(form)) return "oauthVariableKey";
          return form.credentialType === AgentVaultCredentialType.OAuth
            ? "oauthAuthorizationId"
            : "secret";
        })()
      };
      const FORM_FIELD_OF_CREDENTIAL_PART: Record<string, keyof TServiceForm> = {
        username: "username",
        password: "secret",
        value: "secret",
        privateKey: "sshPrivateKey",
        certificate: "sshCertificate",
        headerName: "headerName",
        headerPrefix: "headerPrefix"
      };
      const next: TServiceErrors = {};
      let earliest: number | null = null;
      let unmapped = false;
      response.message.forEach((issue) => {
        const root = String(issue.path[0]);
        const issueStep = STEP_OF_FIELD[root];
        if (!issueStep) {
          unmapped = true;
          return;
        }
        const credentialPart =
          root === "credential" ? FORM_FIELD_OF_CREDENTIAL_PART[String(issue.path[1])] : undefined;
        const target = (() => {
          if (issue.path.length > 1 && (root === "customHeaders" || root === "substitutions"))
            return issue.path.join(".");
          if (root === "responseMasking")
            return issue.path[1] === "jsonKeys" ? "maskJsonKeys" : "maskPatterns";
          if (root === "credential" && isGitHub && issue.path[1] && issue.path[1] !== "type")
            return `githubCredential.${issue.path[1]}`;
          return credentialPart ?? FORM_FIELD_OF[root] ?? root;
        })();
        if (
          target === "secret" &&
          memberProvides(AgentVaultVariableReferenceField.CredentialValue)
        ) {
          unmapped = true;
          return;
        }
        next[target] = next[target] ?? issue.message;
        const index = stepKeys.indexOf(issueStep);
        if (index !== -1 && (earliest === null || index < earliest)) earliest = index;
      });
      setErrors(next);
      if (earliest !== null) setStep(earliest);
      return unmapped;
    }

    return true;
  };

  const save = async () => {
    setSaving(true);
    try {
      if (service) await update.mutateAsync(buildUpdateServiceRequest(service, form));
      else await create.mutateAsync(buildCreateServiceRequest(accessBundleId, form));
      saved(`Service ${form.name} ${isCreate ? "created" : "updated"}`);
      completed.current = true;
      return true;
    } catch (error) {
      if (!showSaveError(error)) return false;
      return readableFailure(`Failed to ${isCreate ? "create" : "update"} service`)(error);
    } finally {
      setSaving(false);
    }
  };

  const nameAndDescription = (
    <>
      <Field
        label="Name"
        description={
          nativeType
            ? `Agents reach it at ${form.name || "<name>"}.svc.agent-vault.`
            : "Use lowercase letters, numbers, and hyphens."
        }
        error={err("name")}
        wide
      >
        <Input
          value={form.name}
          maxLength={64}
          invalid={Boolean(err("name"))}
          placeholder={nativeType ? NATIVE_NAME_PLACEHOLDERS[nativeType] : "github-api"}
          autoComplete="off"
          onChange={(event) => set("name", event.target.value)}
        />
      </Field>
      <Field
        label="Description"
        optional
        description="Agents read this to decide when to use the service."
        error={err("description")}
        wide
      >
        <Textarea
          rows={2}
          maxLength={256}
          value={form.description}
          aria-invalid={Boolean(err("description")) || undefined}
          onChange={(event) => set("description", event.target.value)}
        />
      </Field>
    </>
  );

  const detailsContent: ReactNode = (() => {
    if (isMcp)
      return (
        <Stack gap={16}>
          {nameAndDescription}
          <Field label="Server URL" error={err("serverUrl")} wide>
            <Input
              mono
              value={form.serverUrl}
              invalid={Boolean(err("serverUrl"))}
              placeholder="https://mcp.example.com/mcp"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => set("serverUrl", event.target.value)}
            />
          </Field>
          <Field label="Transport" error={err("transport")}>
            <Select
              label="Transport"
              value={form.transport}
              options={Object.values(AgentVaultMcpTransport).map((transport) => ({
                value: transport,
                label: TRANSPORT_LABELS[transport]
              }))}
              onChange={(next) => set("transport", next as AgentVaultMcpTransport)}
            />
          </Field>
        </Stack>
      );
    if (nativeType)
      return (
        <Stack gap={16}>
          {nameAndDescription}
          <Field label="Host" error={err("host")} wide>
            <Input
              mono
              value={form.host}
              invalid={Boolean(err("host"))}
              placeholder="db.internal.example.com"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => set("host", event.target.value)}
            />
          </Field>
          <Field label={isClickhouse ? "HTTP port" : "Port"} error={err("port")}>
            <Input
              mono
              inputMode="numeric"
              value={form.port}
              invalid={Boolean(err("port"))}
              onChange={(event) => set("port", event.target.value)}
            />
          </Field>
          {isClickhouse && (
            <Field
              label="Native port"
              optional
              description="clickhouse-client and other native-protocol clients need this port. curl, JDBC and clickhouse-connect use the HTTP port."
              error={err("nativePort")}
            >
              <Input
                mono
                inputMode="numeric"
                value={form.nativePort}
                invalid={Boolean(err("nativePort"))}
                autoComplete="off"
                onChange={(event) => set("nativePort", event.target.value)}
              />
            </Field>
          )}
          {hasDatabase(form.serviceType) && (
            <Field label="Database" error={err("database")} wide>
              <Input
                mono
                value={form.database}
                invalid={Boolean(err("database"))}
                placeholder={isClickhouse ? undefined : "orders"}
                autoComplete="off"
                onChange={(event) => set("database", event.target.value)}
              />
            </Field>
          )}
          {hasTls(form.serviceType) && (
            <>
              <Switch label="Use TLS" checked={form.tlsEnabled} onChange={switchTls} />
              {form.tlsEnabled && (
                <>
                  <Switch
                    label="Verify the server certificate"
                    checked={form.tlsVerify}
                    onChange={(checked) => set("tlsVerify", checked)}
                  />
                  <Field
                    label="CA certificate"
                    optional
                    description="PEM. Leave blank to trust the system certificate authorities."
                    error={err("tlsCa")}
                    wide
                  >
                    <Textarea
                      mono
                      rows={4}
                      value={form.tlsCa}
                      aria-invalid={Boolean(err("tlsCa")) || undefined}
                      onChange={(event) => set("tlsCa", event.target.value)}
                    />
                  </Field>
                </>
              )}
            </>
          )}
        </Stack>
      );
    return (
      <Stack gap={16}>
        {nameAndDescription}
        <Field
          label="Hosts"
          description="Press Enter after each host. Use *.example.com for every subdomain."
          error={err("hosts") ?? err("hostDraft")}
          wide
        >
          <TagsInput
            label="Hosts"
            mono
            value={form.hosts}
            invalid={Boolean(err("hosts") ?? err("hostDraft"))}
            placeholder="api.example.com"
            draft={form.hostDraft}
            onDraftChange={(hostDraft) => set("hostDraft", hostDraft)}
            onChange={(hosts) => set("hosts", hosts)}
          />
        </Field>
        <Field label="Allowed methods" error={err("methods")} wide>
          <MultiSelect
            label="Allowed methods"
            allLabel="All methods"
            options={HTTP_METHODS.map((method) => ({
              value: method,
              label: method
            }))}
            value={form.methods}
            invalid={Boolean(err("methods"))}
            onChange={(methods) => set("methods", methods as TServiceForm["methods"])}
          />
        </Field>
        <Field
          label="Allowed path prefixes"
          optional
          description="Leave empty to allow every path."
          error={err("pathPrefixes") ?? err("pathDraft")}
          wide
        >
          <TagsInput
            label="Allowed path prefixes"
            mono
            value={form.pathPrefixes}
            invalid={Boolean(err("pathPrefixes") ?? err("pathDraft"))}
            placeholder="/v1/"
            onChange={(prefixes) => set("pathPrefixes", prefixes)}
          />
        </Field>
      </Stack>
    );
  })();

  const credentialTypes = (() => {
    if (nativeType) return NATIVE_CREDENTIAL_TYPES[nativeType];
    if (isMcp) return [AgentVaultCredentialType.OAuth, AgentVaultCredentialType.Bearer];
    return HTTP_CREDENTIAL_TYPES;
  })();
  const secretLabel = form.credentialType === AgentVaultCredentialType.Basic ? "Password" : "Token";
  const hasStoredSecret =
    Boolean(service) &&
    service?.credential.type === form.credentialType &&
    !storedMemberProvided(service, AgentVaultVariableReferenceField.CredentialValue);
  const hasStoredUsername =
    Boolean(service) &&
    service?.credential.type === form.credentialType &&
    !storedMemberProvided(service, AgentVaultVariableReferenceField.CredentialUsername);
  const isBearer = form.credentialType === AgentVaultCredentialType.Bearer;
  const hasCertificateToKeep =
    form.credentialType === AgentVaultCredentialType.SshKey &&
    service?.credential.type === AgentVaultCredentialType.SshKey &&
    service.credential.hasCertificate;
  const memberSwitch = (field: TAgentVaultMemberProvidedField, label: string, disabled = false) => (
    <Switch
      id={`member-provided-${field}`}
      size="sm"
      label={
        <>
          Member provided<span className="sr-only">{` ${label.toLowerCase()}`}</span>
        </>
      }
      checked={memberProvides(field)}
      disabled={disabled}
      onChange={(checked) => toggleMemberProvided(field, checked)}
    />
  );
  const memberProvidedField = (label: string, toggle: ReactNode) => (
    <Field label={label} actions={toggle} wide>
      <Input
        disabledReason={`Each member sets their own ${label.toLowerCase()} from the access bundle page.`}
        icon="lock"
        aria-label={`${label}, set by each member`}
        placeholder="Set by each member"
      />
    </Field>
  );
  const variableField = (
    key: "secret" | "username",
    label: string,
    hasStored: boolean,
    allowsVariables = true,
    toggle?: ReactNode
  ) => {
    const keptKeys =
      hasStored && form[key] === UNCHANGED_SECRET
        ? storedVariableKeys(
            service,
            key === "secret"
              ? AgentVaultVariableReferenceField.CredentialValue
              : AgentVaultVariableReferenceField.CredentialUsername
          )
        : [];
    const defaultDescription = allowsVariables ? "Paste the value." : undefined;
    return (
      <Field
        label={label}
        description={
          keptKeys.length ? (
            <StoredVariableKeys intro="Current value uses" keys={keptKeys} />
          ) : (
            defaultDescription
          )
        }
        error={err(key)}
        actions={toggle}
        wide
      >
        <StoredSecretInput
          label={label}
          value={form[key]}
          hasStored={hasStored && form[key] !== ""}
          invalid={Boolean(err(key))}
          trailing={
            form.credentialType === AgentVaultCredentialType.Basic &&
            hasStored &&
            form[key] !== "" && (
              <Button variant="ghost" iconOnly icon="x" onClick={() => set(key, "")}>
                {`Clear ${label.toLowerCase()}`}
              </Button>
            )
          }
          onChange={(value) => set(key, value)}
        />
      </Field>
    );
  };

  const usernameToggle = memberSwitch(
    AgentVaultVariableReferenceField.CredentialUsername,
    "Username",
    form.credentialType === AgentVaultCredentialType.SshKey
  );
  const secretToggle = memberSwitch(AgentVaultVariableReferenceField.CredentialValue, secretLabel);

  const credentialContent = (
    <Stack gap={16}>
      {credentialTypes.length > 1 && (
        <Field label="Credential" error={err("credentialType")}>
          <Select
            label="Credential"
            value={form.credentialType}
            options={credentialTypes.map((type) => ({
              value: type,
              label: credentialLabel(form.serviceType, type)
            }))}
            onChange={(next) => selectCredentialType(next as AgentVaultCredentialType)}
          />
        </Field>
      )}
      {form.credentialType === AgentVaultCredentialType.OAuth &&
        !isMemberProvided &&
        canPickOAuthVariable && (
          <Field label="Sign-in">
            <Select
              label="Sign-in"
              value={form.oauthUsesVariable ? OAuthSource.Variable : OAuthSource.ConnectHere}
              options={OAUTH_SOURCE_OPTIONS}
              onChange={(next) => selectOAuthSource(next as OAuthSource)}
            />
          </Field>
        )}
      {isGitHub && (
        <GitHubCredentialFields projectId={projectId} installation={gitHubInstallation} api={api} />
      )}
      {isOAuthVariableCredential(form) && (
        <OAuthVariableField projectId={projectId} service={service} api={api} />
      )}
      {isOAuthSettingsCredential(form) && (
        <ServiceOAuthSignIn
          projectId={projectId}
          service={service}
          api={api}
          onWaitingChange={setSigningIn}
        />
      )}
      {form.credentialType === AgentVaultCredentialType.Passthrough && (
        <Field label="Pass-through">
          <span>The proxy sends requests as the agent made them, with no credential added.</span>
        </Field>
      )}
      {isBearer && (
        <Inline gap={12} align="start">
          <InlineGrow>
            <Field label="Header name" error={err("headerName")}>
              <Input
                mono
                value={form.headerName ?? ""}
                invalid={Boolean(err("headerName"))}
                placeholder="Authorization"
                onChange={(event) => set("headerName", event.target.value)}
              />
            </Field>
          </InlineGrow>
          <Field label="Prefix" optional error={err("headerPrefix")}>
            <Input
              mono
              width="md"
              value={form.headerPrefix ?? ""}
              invalid={Boolean(err("headerPrefix"))}
              placeholder="Bearer"
              onChange={(event) => set("headerPrefix", event.target.value)}
            />
          </Field>
        </Inline>
      )}
      {(form.credentialType === AgentVaultCredentialType.Basic ||
        form.credentialType === AgentVaultCredentialType.SshKey) &&
        (memberProvides(AgentVaultVariableReferenceField.CredentialUsername)
          ? memberProvidedField("Username", usernameToggle)
          : variableField(
              "username",
              "Username",
              hasStoredUsername,
              form.credentialType !== AgentVaultCredentialType.SshKey,
              usernameToggle
            ))}
      {form.credentialType === AgentVaultCredentialType.SshKey && (
        <>
          <Field label="Private key" error={err("sshPrivateKey")} wide>
            <StoredSecretInput
              label="Private key"
              multiline
              value={form.sshPrivateKey}
              hasStored={service?.credential.type === AgentVaultCredentialType.SshKey}
              invalid={Boolean(err("sshPrivateKey"))}
              onChange={(value) => set("sshPrivateKey", value)}
            />
          </Field>
          <Field
            label="Certificate"
            optional
            error={err("sshCertificate")}
            description={
              hasCertificateToKeep && form.sshCertificateRemoved
                ? "The stored certificate is removed when you save."
                : undefined
            }
            help={
              hasCertificateToKeep ? (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    patch({
                      sshCertificateRemoved: !form.sshCertificateRemoved,
                      sshCertificate: UNCHANGED_SECRET
                    })
                  }
                >
                  {form.sshCertificateRemoved ? "Keep certificate" : "Remove certificate"}
                </Button>
              ) : undefined
            }
            wide
          >
            {!(hasCertificateToKeep && form.sshCertificateRemoved) && (
              <StoredSecretInput
                label="Certificate"
                multiline
                value={form.sshCertificate}
                hasStored={hasCertificateToKeep}
                invalid={Boolean(err("sshCertificate"))}
                onChange={(value) => set("sshCertificate", value)}
              />
            )}
          </Field>
        </>
      )}
      {(isBearer || form.credentialType === AgentVaultCredentialType.Basic) &&
        (memberProvides(AgentVaultVariableReferenceField.CredentialValue)
          ? memberProvidedField(secretLabel, secretToggle)
          : variableField("secret", secretLabel, hasStoredSecret, true, secretToggle))}
      {!nativeType &&
        (!isGitHub || form.customHeaders.length > 0 || form.substitutions.length > 0) && (
          <>
            <Separator />
            <CustomHeaderFields api={api} />
            {kind === "http" && <SubstitutionFields api={api} />}
          </>
        )}
    </Stack>
  );

  const hookContent = (
    <Field
      label="Hook"
      error={err("hook")}
      actions={
        form.hook.hookId && canEditHooks && selectedHook.data ? (
          <Button variant="link" onClick={() => setIsEditingHook(true)}>
            Edit hook
          </Button>
        ) : undefined
      }
      description={
        isHooksOnPlan ? (
          <>
            Your server allows or refuses what agents send before the proxy adds the credential.
            {otherHookServices.length > 0 &&
              ` Also used by ${listNames(otherHookServices.map((entry) => entry.name))}, so edits to the hook apply there too.`}
          </>
        ) : (
          <>
            Hooks aren&apos;t included in your plan, so this service&apos;s hook can&apos;t be set
            or changed. You can still remove it. A hook it already has keeps working.{" "}
            <Button
              variant="link"
              onClick={() =>
                openUpgradeGate({
                  intent: AgentVaultHooksUpgradeIntent,
                  paywallKey: "agent-vault.hooks"
                })
              }
            >
              Upgrade
            </Button>
          </>
        )
      }
    >
      <Combobox
        label="Hook"
        placeholder="No hook"
        searchPlaceholder="Search hooks"
        emptyText="No hooks yet"
        noMatchText="No hooks match your search"
        value={form.hook.hookId}
        disabled={!isHooksOnPlan && !form.hook.hookId}
        loading={savedHooks.isFetching}
        clearable
        clearLabel="Remove hook"
        options={[
          ...(form.hook.hookId &&
          (!isHooksOnPlan || !savedHooks.data?.hooks.some((hook) => hook.id === form.hook.hookId))
            ? [{ value: form.hook.hookId, label: form.hook.hookName || "Current hook" }]
            : []),
          ...(isHooksOnPlan ? (savedHooks.data?.hooks ?? []) : []).map((hook) => ({
            value: hook.id,
            label: hook.name,
            description: hook.url
          }))
        ]}
        onSearch={setHookSearch}
        creation={
          isHooksOnPlan && canCreateHooks
            ? {
                mode: "action",
                label: "Create hook",
                onSelect: ({ query, complete }) => setCreatingHook({ query, complete })
              }
            : undefined
        }
        onValueChange={(next) => {
          if (next === form.hook.hookId) return;
          const hook = savedHooks.data?.hooks.find((entry) => entry.id === next);
          set(
            "hook",
            next
              ? { ...form.hook, hookId: next, hookName: hook?.name ?? form.hook.hookName }
              : serviceHookDraftOf()
          );
          setErrors({});
        }}
      />
    </Field>
  );

  const hookNarrowingContent = (() => {
    if (!form.hook.hookId) return null;
    const setNarrowing = (values: Partial<TServiceForm["hook"]>) => {
      setForm((current) => ({ ...current, hook: { ...current.hook, ...values } }));
      setErrors((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([key]) => key !== "hook" && !key.startsWith("hook."))
        )
      );
    };
    if (kind === "http")
      return (
        <>
          <Field label="Methods" error={err("hook.methods")} wide>
            <MultiSelect
              label="Methods"
              allLabel="All methods"
              options={HTTP_METHODS.map((method) => ({ value: method, label: method }))}
              value={form.hook.methods}
              disabled={!isHooksOnPlan}
              invalid={Boolean(err("hook.methods"))}
              onChange={(methods) =>
                setNarrowing({ methods: methods as TServiceForm["hook"]["methods"] })
              }
            />
          </Field>
          <Field
            label="Paths"
            optional
            description="Path prefixes. Leave empty to match every path."
            error={err("hook.paths")}
            wide
          >
            <TagsInput
              label="Paths"
              mono
              value={form.hook.paths}
              draft={form.hook.pathDraft}
              disabled={!isHooksOnPlan}
              invalid={Boolean(err("hook.paths"))}
              placeholder="/repos"
              onDraftChange={(pathDraft) => setNarrowing({ pathDraft })}
              onChange={(paths) => setNarrowing({ paths })}
            />
          </Field>
        </>
      );
    if (isMcp)
      return (
        <Field
          label="Tools"
          optional
          description="Exact tool names. Leave empty to match every tool."
          error={err("hook.tools")}
          wide
        >
          <TagsInput
            label="Tools"
            mono
            value={form.hook.tools}
            draft={form.hook.toolDraft}
            disabled={!isHooksOnPlan}
            invalid={Boolean(err("hook.tools"))}
            placeholder="delete_issue"
            onDraftChange={(toolDraft) => setNarrowing({ toolDraft })}
            onChange={(tools) => setNarrowing({ tools })}
          />
        </Field>
      );
    return <SmallText muted>Every connection to this service goes to the hook.</SmallText>;
  })();

  const reviewTarget = (() => {
    if (isMcp) return form.serverUrl;
    if (nativeType)
      return (
        [form.host, form.port].filter(Boolean).join(":") +
        (form.database ? `/${form.database}` : "")
      );
    return form.hosts.join(", ");
  })();
  const credentialSummary = (() => {
    if (isOAuthVariableCredential(form)) {
      const key = form.oauthVariableKey || storedOAuthVariableKey(service);
      return key ? `OAuth, uses the ${key} variable` : "OAuth, uses an OAuth variable";
    }
    if (form.credentialType === AgentVaultCredentialType.OAuth)
      return `OAuth, ${oauthStatusLabel(form, service).toLowerCase()}`;
    return credentialLabel(form.serviceType, form.credentialType);
  })();
  const fieldOutcome = (key: "secret" | "username", field: TAgentVaultMemberProvidedField) => {
    if (memberProvides(field)) return "Set by each member";
    const value = form[key];
    if (
      !service ||
      service.credential.type !== form.credentialType ||
      storedMemberProvided(service, field)
    )
      return value ? "Set" : "None";
    if (value === UNCHANGED_SECRET) return "Unchanged";
    if (value) return "Replaced";
    return form.credentialType === AgentVaultCredentialType.Basic ? "Cleared" : "Unchanged";
  };
  const hasStoredKey = service?.credential.type === AgentVaultCredentialType.SshKey;
  const keyOutcome = (value: string | undefined, hasStored: boolean, isRemoved = false) => {
    if (hasStored && isRemoved) return "Removed";
    if (hasStored && (value === UNCHANGED_SECRET || !value?.trim())) return "Unchanged";
    if (value?.trim()) return hasStored ? "Replaced" : "Set";
    return "None";
  };
  const credentialFieldItems: [string, string][] = (() => {
    if (isGitHub && form.githubCredential) {
      const names = new Map(
        gitHubInstallation.data?.repositories.map(({ id, fullName }) => [id, fullName])
      );
      return [
        [
          "Repositories",
          form.githubCredential.repositories.ids.map((id) => names.get(id) ?? String(id)).join(", ")
        ],
        [
          "Contents",
          form.githubCredential.permissions.contents === "write" ? "Read and write" : "Read only"
        ],
        ["Maximum session", `${form.githubCredential.maxSessionSeconds / 60} min`]
      ];
    }
    if (form.credentialType === AgentVaultCredentialType.SshKey)
      return [
        ["Username", keyOutcome(form.username, hasStoredKey)],
        ["Private key", keyOutcome(form.sshPrivateKey, hasStoredKey)],
        [
          "Certificate",
          keyOutcome(form.sshCertificate, Boolean(hasCertificateToKeep), form.sshCertificateRemoved)
        ]
      ];
    if (form.credentialType === AgentVaultCredentialType.Basic)
      return [
        ["Username", fieldOutcome("username", AgentVaultVariableReferenceField.CredentialUsername)],
        ["Password", fieldOutcome("secret", AgentVaultVariableReferenceField.CredentialValue)]
      ];
    if (isBearer)
      return [["Token", fieldOutcome("secret", AgentVaultVariableReferenceField.CredentialValue)]];
    return [];
  })();
  const tlsSummary = (() => {
    if (!form.tlsEnabled) return "Off";
    if (!form.tlsVerify) return "On, doesn't verify the certificate";
    return form.tlsCa.trim()
      ? "On, verifies the certificate with a custom CA"
      : "On, verifies the certificate";
  })();
  const hookNarrowing = buildHookNarrowing(form.hook, form.serviceType);
  const hookChecks =
    [hookNarrowing.methods, hookNarrowing.paths, hookNarrowing.tools]
      .filter((values) => values?.length)
      .map((values) => values?.join(", "))
      .join(" on ") || (nativeType ? "Every connection" : "Every request");
  const toolsSummary =
    form.toolScope === McpToolScope.All ? "All tools" : `${form.allowedTools.length} selected`;

  const maskingSummary =
    responseMaskingSummary(
      buildResponseMasking({
        presets: form.maskPresets,
        patterns: form.maskPatterns,
        jsonKeys: form.maskJsonKeys
      })
    ).join(", ") || "Off";

  const reviewItems: [string, string][] = [
    ["Type", SERVICE_TYPE_LABELS[form.serviceType]],
    ["Name", form.name],
    ...(form.description.trim()
      ? [["Description", form.description.trim()] as [string, string]]
      : []),
    [isMcp ? "Server URL" : "Target", reviewTarget || "-"],
    ...(isMcp ? [["Transport", TRANSPORT_LABELS[form.transport]] as [string, string]] : []),
    ...(isClickhouse
      ? [["Native port", form.nativePort.trim() || "Not set"] as [string, string]]
      : []),
    ...(hasTls(form.serviceType) ? [["TLS", tlsSummary] as [string, string]] : []),
    ...(kind === "http"
      ? ([
          ["Methods", isAllMethods(form.methods) ? "All methods" : form.methods.join(", ")],
          ["Path prefixes", form.pathPrefixes.length ? form.pathPrefixes.join(", ") : "Every path"]
        ] as [string, string][])
      : []),
    ["Credential", credentialSummary],
    ...credentialFieldItems,
    ...(isMcp ? [["Tools", toolsSummary] as [string, string]] : []),
    ...(form.customHeaders.length
      ? [
          ["Custom headers", form.customHeaders.map((header) => header.name).join(", ")] as [
            string,
            string
          ]
        ]
      : []),
    ...(form.substitutions.length
      ? [
          [
            "Substitutions",
            form.substitutions.map((substitution) => substitution.placeholder).join(", ")
          ] as [string, string]
        ]
      : []),
    ...(nativeType ? [] : [["Masking", maskingSummary] as [string, string]]),
    ...(canReadHooks ? [["Hook", form.hook.hookName || "Off"] as [string, string]] : []),
    ...(canReadHooks && form.hook.hookId ? [["Hook checks", hookChecks] as [string, string]] : [])
  ];

  const isAuthorizationMissing = isOAuthAuthorizationMissing(form, service);
  const isAuthorizationRejected = isOAuthAuthorizationRejected(form, service);
  const signingInReason = signingIn ? "Finish or cancel signing in first." : undefined;

  const customName = (() => {
    if (nativeType) return NATIVE_SERVICE_META[nativeType].label;
    return isMcp ? "Custom MCP server" : "Custom HTTP API";
  })();

  const templateStep: MultiStepStep = {
    title: "Template",
    summary: picked ? (template?.name ?? customName) : undefined,
    render: ({ next }) => (
      <ServiceTemplatePicker
        onSelect={(choice, serviceType) => {
          const nextForm = formFromTemplate(choice, serviceType);
          setTemplate(choice);
          setForm(nextForm);
          setPickedForm(nextForm);
          setErrors({});
          setLoadedTools(null);
          setPicked(true);
          next();
        }}
      />
    )
  };

  const applyRequestType = (serviceType: AgentVaultServiceType) => {
    if (!fromRequest) return;
    const next = formFromRequest(serviceType, fromRequest.host, fromRequest.path);
    setTemplate(next.template);
    setForm(next.form);
    setErrors({});
    setLoadedTools(null);
  };

  const switchRequestType = (serviceType: AgentVaultServiceType) => {
    if (!fromRequest || serviceType === form.serviceType) return;
    const untouched = formFromRequest(form.serviceType, fromRequest.host, fromRequest.path).form;
    if (JSON.stringify(form) === JSON.stringify(untouched)) applyRequestType(serviceType);
    else setSwitchingTo(serviceType);
  };

  const steps: MultiStepStep[] = [
    ...(hasTemplateStep ? [templateStep] : []),
    {
      title: "Details",
      summary: form.name || undefined,
      validate: () => validateStep(ServiceStep.Details),
      content: fromRequest ? (
        <Stack gap={16}>
          <Field label="Service type" wide>
            <Select
              label="Service type"
              value={isMcp ? AgentVaultServiceType.Mcp : AgentVaultServiceType.Http}
              options={[AgentVaultServiceType.Http, AgentVaultServiceType.Mcp].map((type) => ({
                value: type,
                label: SERVICE_TYPE_LABELS[type]
              }))}
              onChange={(next) => switchRequestType(next as AgentVaultServiceType)}
            />
          </Field>
          {detailsContent}
        </Stack>
      ) : (
        detailsContent
      )
    },
    {
      title: "Credential",
      summary: isAuthorizationRejected
        ? "Authorize again"
        : credentialLabel(form.serviceType, form.credentialType),
      validate: () => validateStep(ServiceStep.Credential),
      disabledReason:
        signingInReason ?? (isAuthorizationMissing ? "Authorize the service first." : undefined),
      content: credentialContent
    },
    ...(isMcp
      ? [
          {
            title: "Tools",
            summary: toolsSummary,
            validate: () => validateStep(ServiceStep.Tools),
            disabledReason: signingInReason,
            content: (
              <McpToolsFields
                projectId={projectId}
                service={service}
                api={api}
                loaded={loadedTools}
                onLoaded={setLoadedTools}
                isAuthorizationExpired={isAuthorizationRejected}
                isCredentialMemberProvided={isMemberProvided}
                onGoToDetails={() => goTo(ServiceStep.Details)}
                onGoToCredential={() => goTo(ServiceStep.Credential)}
                onWaitingChange={setSigningIn}
              />
            )
          }
        ]
      : []),
    ...(nativeType
      ? []
      : [
          {
            title: "Masking",
            summary: maskingSummary,
            validate: () => validateStep(ServiceStep.Masking),
            content: <MaskingFields form={form} set={set} err={err} />
          }
        ]),
    ...(showHook
      ? [
          {
            title: "Hook",
            summary: form.hook.hookName || "Off",
            validate: () => validateStep(ServiceStep.Hook),
            content: (
              <Stack gap={16}>
                {hookContent}
                {hookNarrowingContent}
              </Stack>
            )
          }
        ]
      : []),
    {
      title: "Review",
      validate: async () => {
        const invalidStep = stepKeys.find(
          (key) => key !== ServiceStep.Template && key !== ServiceStep.Review && !validateStep(key)
        );
        if (invalidStep) {
          goTo(invalidStep);
          return false;
        }
        const pending = membersClearedNotice(form, service);
        if (pending) {
          setNotice(pending);
          return false;
        }
        return save();
      },
      content: <DataList variant="props" items={reviewItems} />
    }
  ];

  const title = (() => {
    if (service) return `Edit ${service.name}`;
    if (!picked) return "Add service";
    const name = template?.name ?? customName;
    const image =
      template?.image ?? (nativeType ? NATIVE_SERVICE_META[nativeType].image : undefined);
    return <ProviderLabel provider={{ name, image }}>Add {name}</ProviderLabel>;
  })();

  const stepClose = useMultiStepClose();

  return (
    <>
      <MultiStep
        onCancel={stepClose.onCancel}
        variant="sheet"
        completeVariant="accent"
        size="lg"
        title={title}
        open
        navigable={!isCreate}
        step={step}
        onStepChange={stepClose.step((next) => {
          // Leaving the Credential step unmounts it, which drops a sign-in still open.
          if (signingInReason) {
            toast({ title: signingInReason });
            return;
          }
          if (hasTemplateStep && next === 0) {
            if (JSON.stringify(form) !== JSON.stringify(pickedForm)) {
              setLeavingTemplate(true);
              return;
            }
            setPicked(false);
          }
          setStep(next);
        })}
        onOpenChange={stepClose.open((next) => {
          if (next) return;
          if (completed.current || !dirty) {
            close();
            return;
          }
          setDiscarding(true);
        })}
        completeLabel={isCreate ? "Add service" : "Save"}
        onComplete={() => undefined}
        steps={steps}
      />
      <DiscardChangesAlertDialog open={discarding} onOpenChange={setDiscarding} onDiscard={close} />
      <DiscardChangesAlertDialog
        open={leavingTemplate}
        onOpenChange={setLeavingTemplate}
        onDiscard={() => {
          setPicked(false);
          setStep(0);
        }}
      />
      {upgradeGate}
      {isEditingHook && selectedHook.data && (
        <HookFormSheet
          key={selectedHook.data.id}
          projectId={projectId}
          hook={selectedHook.data}
          onSaved={(hook) => {
            if (hook.id === form.hook.hookId && hook.name !== form.hook.hookName)
              setForm((current) => ({
                ...current,
                hook: { ...current.hook, hookName: hook.name }
              }));
          }}
          onOpenChange={setIsEditingHook}
        />
      )}
      {creatingHook && (
        <HookFormSheet
          projectId={projectId}
          initialName={creatingHook.query}
          onSaved={(hook) => {
            creatingHook.complete({ value: hook.id, label: hook.name });
            set("hook", { ...serviceHookDraftOf(), hookId: hook.id, hookName: hook.name });
          }}
          onOpenChange={(open) => {
            if (!open) setCreatingHook(null);
          }}
        />
      )}
      <DiscardChangesAlertDialog
        open={Boolean(switchingTo)}
        onOpenChange={(open) => !open && setSwitchingTo(null)}
        onDiscard={() => {
          if (switchingTo) applyRequestType(switchingTo);
          setSwitchingTo(null);
        }}
      />
      <AlertDialog
        open={Boolean(notice)}
        onOpenChange={(open) => !open && !saving && setNotice(null)}
      >
        <AlertDialogContent tone="danger" pending={saving}>
          <AlertDialogHeader>
            <AlertDialogTitle>{notice?.title}</AlertDialogTitle>
            <AlertDialogDescription>{notice?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async (event) => {
                event.preventDefault();
                try {
                  const done = await save();
                  setNotice(null);
                  if (done) close();
                } catch (error) {
                  setNotice(null);
                  failed(`Failed to ${isCreate ? "create" : "update"} service`, error);
                }
              }}
            >
              Remove and save
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
