import type { Dispatch, SetStateAction } from "react";
import slugify from "@sindresorhus/slugify";

import { BLANK_OAUTH_VARIABLE_FORM } from "@app/components/agent-vault/oauthVariableForm";
import {
  defaultNativePorts,
  displayHostPattern,
  HTTP_METHODS,
  isNativeService,
  isOAuthVariableService,
  maskingFormOf,
  McpToolScope,
  oauthFormSettingsOf,
  serviceHookDraftOf,
  storedMemberFields,
  storedOAuthVariableKey,
  type TServiceForm,
  UNCHANGED_SECRET
} from "@app/components/agent-vault/service-sheet/serviceSchema";
import { hostError } from "@app/helpers/agentVaultHostPattern";
import {
  type AgentVaultHttpTemplate,
  type AgentVaultMcpTemplate,
  type AgentVaultTemplate,
  findMcpTemplateForHostPattern,
  findTemplateForHostPattern,
  lastPathSegment
} from "@app/helpers/agentVaultTemplates";
import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultServiceType,
  AgentVaultVariableReferenceField,
  isNativeServiceType,
  type TAgentVaultNativeServiceType
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultMemberProvidedField,
  TAgentVaultService
} from "@app/hooks/api/agentVault/types";

export type TServiceErrors = Record<string, string | undefined>;

export type TServiceFormApi = {
  form: TServiceForm;
  set: <K extends keyof TServiceForm>(key: K, value: TServiceForm[K]) => void;
  patch: (values: Partial<TServiceForm>) => void;
  err: (key: string) => string | undefined;
  setErrors: Dispatch<SetStateAction<TServiceErrors>>;
  storedKeys: (field: AgentVaultVariableReferenceField, rowId?: string) => string[];
};

export const storedVariableKeys = (
  service: TAgentVaultService | undefined,
  field: AgentVaultVariableReferenceField,
  rowId?: string
) =>
  (service?.variableReferences ?? [])
    .filter((reference) => {
      if (reference.field !== field) return false;
      if (reference.field === AgentVaultVariableReferenceField.CustomHeader)
        return reference.customHeaderId === rowId;
      if (reference.field === AgentVaultVariableReferenceField.Substitution)
        return reference.substitutionId === rowId;
      return true;
    })
    .map((reference) => reference.key);

export const BLANK_SERVICE_FORM: TServiceForm = {
  serviceType: AgentVaultServiceType.Http,
  name: "",
  description: "",
  serverUrl: "",
  transport: AgentVaultMcpTransport.StreamableHttp,
  hosts: [],
  host: "",
  port: "",
  nativePort: "",
  database: "",
  tlsEnabled: true,
  tlsVerify: true,
  tlsCa: "",
  availableThroughMcpGateways: true,
  sshPrivateKey: "",
  sshCertificate: "",
  sshCertificateRemoved: false,
  hostDraft: "",
  pathDraft: "",
  toolScope: McpToolScope.All,
  allowedTools: [],
  credentialType: AgentVaultCredentialType.Passthrough,
  headerName: "Authorization",
  headerPrefix: "Bearer",
  username: "",
  secret: "",
  oauthAuthorizationId: "",
  oauthSettings: BLANK_OAUTH_VARIABLE_FORM,
  oauthAuthorizedSettings: "",
  oauthScopes: [],
  oauthAuthorizationRejection: "",
  oauthUsesVariable: false,
  oauthVariableKey: "",
  memberProvidedFields: [],
  methods: [...HTTP_METHODS],
  pathPrefixes: [],
  customHeaders: [],
  substitutions: [],
  maskPresets: [],
  maskPatterns: [],
  maskPatternDraft: "",
  maskJsonKeys: [],
  maskJsonKeyDraft: "",
  hook: serviceHookDraftOf()
};

export const blankFormOf = (serviceType: AgentVaultServiceType): TServiceForm => {
  if (serviceType === AgentVaultServiceType.Http) return BLANK_SERVICE_FORM;
  if (serviceType === AgentVaultServiceType.Mcp)
    return {
      ...BLANK_SERVICE_FORM,
      serviceType,
      credentialType: AgentVaultCredentialType.OAuth
    };
  return {
    ...BLANK_SERVICE_FORM,
    serviceType,
    ...defaultNativePorts(
      serviceType as TAgentVaultNativeServiceType,
      BLANK_SERVICE_FORM.tlsEnabled
    ),
    database: serviceType === AgentVaultServiceType.Clickhouse ? "default" : "",
    credentialType: AgentVaultCredentialType.Basic,
    username:
      serviceType === AgentVaultServiceType.Redis ||
      serviceType === AgentVaultServiceType.Clickhouse
        ? "default"
        : ""
  };
};

const hookFieldsOf = (service: TAgentVaultService) => ({
  hook: serviceHookDraftOf(service.hook)
});

export const formFromService = (service: TAgentVaultService): TServiceForm => {
  const memberProvidedFields = storedMemberFields(service);
  const storedValue = (field: TAgentVaultMemberProvidedField) =>
    memberProvidedFields.includes(field) ? "" : UNCHANGED_SECRET;

  if (isNativeService(service)) {
    const { credential } = service;
    const tlsService = service.type === AgentVaultServiceType.Ssh ? null : service;
    const databaseService =
      service.type === AgentVaultServiceType.Ssh || service.type === AgentVaultServiceType.Redis
        ? null
        : service;
    const isSshKey = credential.type === AgentVaultCredentialType.SshKey;
    return {
      ...blankFormOf(service.type),
      name: service.name,
      description: service.description ?? "",
      host: service.host,
      port: String(service.port),
      nativePort:
        service.type === AgentVaultServiceType.Clickhouse && service.nativePort
          ? String(service.nativePort)
          : "",
      database: databaseService?.database ?? "",
      tlsEnabled: tlsService?.tls.enabled ?? true,
      tlsVerify: tlsService?.tls.verify ?? true,
      tlsCa: tlsService?.tls.ca ?? "",
      // On unless the service says otherwise, which only a PostgreSQL or CockroachDB service does.
      availableThroughMcpGateways:
        !("availableThroughMcpGateways" in service) ||
        service.availableThroughMcpGateways !== false,
      credentialType: credential.type,
      username:
        credential.type === AgentVaultCredentialType.Basic
          ? storedValue(AgentVaultVariableReferenceField.CredentialUsername)
          : UNCHANGED_SECRET,
      secret:
        credential.type === AgentVaultCredentialType.Basic
          ? storedValue(AgentVaultVariableReferenceField.CredentialValue)
          : "",
      memberProvidedFields,
      sshPrivateKey: isSshKey ? UNCHANGED_SECRET : "",
      sshCertificate: isSshKey && credential.hasCertificate ? UNCHANGED_SECRET : "",
      ...hookFieldsOf(service)
    };
  }

  if (service.type === AgentVaultServiceType.Mcp) {
    const { credential } = service;
    const isBearer = credential.type === AgentVaultCredentialType.Bearer;
    return {
      ...blankFormOf(AgentVaultServiceType.Mcp),
      name: service.name,
      description: service.description ?? "",
      serverUrl: service.serverUrl,
      transport: service.transport,
      toolScope: service.allowedTools ? McpToolScope.Selected : McpToolScope.All,
      allowedTools: service.allowedTools ?? [],
      credentialType: isBearer ? AgentVaultCredentialType.Bearer : AgentVaultCredentialType.OAuth,
      headerName: isBearer ? credential.headerName : "Authorization",
      headerPrefix: isBearer ? credential.headerPrefix : "Bearer",
      secret: isBearer && !memberProvidedFields.length ? UNCHANGED_SECRET : "",
      memberProvidedFields,
      oauthSettings: oauthFormSettingsOf(service),
      oauthUsesVariable: isOAuthVariableService(service),
      oauthVariableKey: storedOAuthVariableKey(service),
      customHeaders: service.customHeaders.map((header) => ({
        id: header.id,
        name: header.name,
        prefix: header.prefix,
        value: UNCHANGED_SECRET
      })),
      ...maskingFormOf(service.responseMasking),
      ...hookFieldsOf(service)
    };
  }

  const { credential } = service;
  return {
    ...BLANK_SERVICE_FORM,
    name: service.name,
    description: service.description ?? "",
    hosts: displayHostPattern(service.hostPattern).split(", "),
    credentialType: credential.type,
    headerName:
      credential.type === AgentVaultCredentialType.Bearer ? credential.headerName : "Authorization",
    headerPrefix:
      credential.type === AgentVaultCredentialType.Bearer ? credential.headerPrefix : "Bearer",
    username:
      credential.type === AgentVaultCredentialType.Basic
        ? storedValue(AgentVaultVariableReferenceField.CredentialUsername)
        : undefined,
    secret:
      credential.type === AgentVaultCredentialType.Passthrough
        ? ""
        : storedValue(AgentVaultVariableReferenceField.CredentialValue),
    memberProvidedFields,
    oauthUsesVariable: isOAuthVariableService(service),
    oauthVariableKey: storedOAuthVariableKey(service),
    oauthSettings: oauthFormSettingsOf(service),
    methods: service.allowedMethods ?? [...HTTP_METHODS],
    pathPrefixes: service.allowedPathPrefixes ?? [],
    customHeaders: service.customHeaders.map((header) => ({
      id: header.id,
      name: header.name,
      prefix: header.prefix,
      value: UNCHANGED_SECRET
    })),
    substitutions: service.substitutions.map((substitution) => ({
      id: substitution.id,
      placeholder: substitution.placeholder,
      surfaces: substitution.surfaces,
      value: UNCHANGED_SECRET
    })),
    ...maskingFormOf(service.responseMasking),
    ...hookFieldsOf(service)
  };
};

export const mcpFormFromTemplate = (picked: AgentVaultMcpTemplate | null): TServiceForm => {
  const blank = {
    ...blankFormOf(AgentVaultServiceType.Mcp),
    credentialType: AgentVaultCredentialType.OAuth
  };
  if (!picked) return blank;
  const { credential } = picked;
  return {
    ...blank,
    name: picked.key,
    serverUrl: picked.serverUrl,
    transport: picked.transport,
    credentialType: credential.type,
    ...(credential.type === AgentVaultCredentialType.Bearer && {
      headerName: credential.headerName ?? "Authorization",
      headerPrefix: credential.headerPrefix ?? "Bearer"
    })
  };
};

// A template placeholder like <your-tenant>.atlassian.net is not a host, so it goes into the draft.
export const httpFormFromTemplate = (picked: AgentVaultHttpTemplate | null): TServiceForm => {
  if (!picked) return BLANK_SERVICE_FORM;
  const hosts = picked.hostPattern.split(",").map((host) => host.trim());
  const { credential } = picked;
  return {
    ...BLANK_SERVICE_FORM,
    name: picked.key,
    hosts: hosts.filter((host) => !hostError(host, [])),
    hostDraft: hosts.find((host) => Boolean(hostError(host, []))) ?? "",
    credentialType: credential.type,
    ...(credential.type === AgentVaultCredentialType.Bearer && {
      headerName: credential.headerName ?? "Authorization",
      headerPrefix: credential.headerPrefix ?? "Bearer"
    }),
    ...(credential.type === AgentVaultCredentialType.Basic &&
      credential.username && { username: credential.username })
  };
};

export const formFromTemplate = (
  picked: AgentVaultTemplate | null,
  serviceType: AgentVaultServiceType
): TServiceForm => {
  if (isNativeServiceType(serviceType)) return blankFormOf(serviceType);
  if (serviceType === AgentVaultServiceType.Mcp)
    return mcpFormFromTemplate(picked?.serviceType === AgentVaultServiceType.Mcp ? picked : null);
  return httpFormFromTemplate(picked?.serviceType === AgentVaultServiceType.Http ? picked : null);
};

const requestName = (hostPattern: string) =>
  slugify(hostPattern.replace(/:\d+$/, ""), { lowercase: true }).slice(0, 64).replace(/-+$/, "");

export const formFromRequest = (
  serviceType: AgentVaultServiceType,
  hostPattern: string,
  path = ""
): { template: AgentVaultTemplate | null; form: TServiceForm } => {
  if (serviceType === AgentVaultServiceType.Mcp) {
    const picked = findMcpTemplateForHostPattern(hostPattern) ?? null;
    if (picked) return { template: picked, form: mcpFormFromTemplate(picked) };
    return {
      template: null,
      form: {
        ...mcpFormFromTemplate(null),
        name: requestName(hostPattern),
        serverUrl: `https://${hostPattern}${path.split("?")[0]}`,
        transport:
          lastPathSegment(path) === "sse"
            ? AgentVaultMcpTransport.Sse
            : AgentVaultMcpTransport.StreamableHttp
      }
    };
  }
  const picked = findTemplateForHostPattern(hostPattern) ?? null;
  const form = { ...httpFormFromTemplate(picked), hosts: [hostPattern], hostDraft: "" };
  return { template: picked, form: picked ? form : { ...form, name: requestName(hostPattern) } };
};
