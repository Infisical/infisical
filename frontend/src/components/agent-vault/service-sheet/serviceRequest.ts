import { buildResponseMasking } from "@app/helpers/agentVaultResponseMasking";
import {
  AgentVaultCredentialType,
  AgentVaultServiceType,
  AgentVaultVariableReferenceField,
  isNativeServiceType,
  TAgentVaultMemberProvidedField,
  TAgentVaultNativeServiceType
} from "@app/hooks/api/agentVault";
import {
  TAgentVaultBasicCredentialInput,
  TAgentVaultCredentialInput,
  TAgentVaultCredentialUpdate,
  TAgentVaultOauthCredentialInput,
  TAgentVaultService,
  TAgentVaultServiceHookInput,
  TAgentVaultSshKeyCredentialInput,
  TAgentVaultSshKeyCredentialUpdate,
  TCreateAgentVaultServiceDTO,
  TListAgentVaultMcpToolsDTO,
  TUpdateAgentVaultServiceDTO
} from "@app/hooks/api/agentVault/types";

import { buildHookNarrowing, hookNarrowingDraftOf, sameHookNarrowing } from "../hooks/hookSchema";
import {
  buildOAuthVariableSettings,
  buildOAuthVariableSettingsUpdate,
  isOAuthVariableSignInChanged,
  TOAuthVariableFormValues
} from "../oauthVariableForm";
import {
  hasDatabase,
  hasTls,
  isAllMethods,
  isCredentialMemberProvided,
  isMemberProvidedOAuthService,
  isOAuthVariableCredential,
  isOAuthVariableService,
  McpToolScope,
  BLANK_OAUTH_SETTINGS,
  newOAuthAuthorizationId,
  oauthProviderHostOf,
  serverUrlOf,
  servesMcpGatewayTools,
  storedMemberFields,
  storedMemberOAuthSettings,
  storedOAuthSettings,
  storedOAuthVariableKey,
  TServiceForm,
  UNCHANGED_SECRET
} from "./serviceSchema";

const bearerCredential = (data: TServiceForm) => ({
  type: AgentVaultCredentialType.Bearer as const,
  headerName: data.headerName || undefined,
  headerPrefix: data.headerPrefix ?? "",
  value: data.secret ?? ""
});

const memberFieldsOf = (data: TServiceForm) => {
  const isMemberProvided = (field: TAgentVaultMemberProvidedField) =>
    data.memberProvidedFields.includes(field);
  return {
    bearer: isMemberProvided(AgentVaultVariableReferenceField.CredentialValue)
      ? [AgentVaultVariableReferenceField.CredentialValue as const]
      : [],
    basic: (
      [
        AgentVaultVariableReferenceField.CredentialUsername,
        AgentVaultVariableReferenceField.CredentialValue
      ] as TAgentVaultMemberProvidedField[]
    ).filter(isMemberProvided),
    isMemberProvided
  };
};

const buildBasicCredential = (data: TServiceForm): TAgentVaultBasicCredentialInput => {
  const { basic, isMemberProvided } = memberFieldsOf(data);
  return {
    type: AgentVaultCredentialType.Basic,
    username: isMemberProvided(AgentVaultVariableReferenceField.CredentialUsername)
      ? undefined
      : (data.username ?? ""),
    password: isMemberProvided(AgentVaultVariableReferenceField.CredentialValue)
      ? undefined
      : (data.secret ?? ""),
    memberProvidedFields: basic
  };
};

const buildBearerCredential = (data: TServiceForm) => {
  const { bearer } = memberFieldsOf(data);
  return {
    ...bearerCredential(data),
    value: bearer.length ? undefined : (data.secret ?? ""),
    memberProvidedFields: bearer
  };
};

// Left out on edit unless the variable changes, so the stored one stays: naming a variable needs permission to read
// its value, which keeping it doesn't. An empty key is one the caller can't see.
const oauthVariableCredential = (
  data: TServiceForm,
  service?: TAgentVaultService | null
): TAgentVaultOauthCredentialInput | undefined => {
  if (!data.oauthVariableKey) return undefined;
  if (
    isOAuthVariableService(service) &&
    data.oauthVariableKey === storedOAuthVariableKey(service)
  ) {
    return undefined;
  }
  return { type: AgentVaultCredentialType.OAuth, variable: data.oauthVariableKey };
};

// Sent only with the admin's own OAuth app, and never for an app that finishes the sign-in itself: that app sends the
// secret when it starts one.
const typedClientSecret = (settings: TOAuthVariableFormValues) =>
  settings.clientId.trim() && !settings.redirectUri.trim() && settings.clientSecret
    ? { clientSecret: settings.clientSecret }
    : {};

const MEMBER_CREDENTIAL_FIELDS = [AgentVaultVariableReferenceField.CredentialValue as const];

const MEMBER_OAUTH: TAgentVaultOauthCredentialInput = {
  type: AgentVaultCredentialType.OAuth,
  memberProvidedFields: MEMBER_CREDENTIAL_FIELDS
};

// A service's own sign-in: the authorization made here, which holds the settings it was made with, or the settings to
// sign in with later.
const ownOAuthCredential = (data: TServiceForm): TAgentVaultOauthCredentialInput => {
  const authorizationId = newOAuthAuthorizationId(data);
  if (authorizationId) return { type: AgentVaultCredentialType.OAuth, authorizationId };
  return {
    type: AgentVaultCredentialType.OAuth,
    ...buildOAuthVariableSettings(data.oauthSettings),
    ...typedClientSecret(data.oauthSettings)
  };
};

// Members always finish on Infisical's callback page, so a custom redirect URI never goes with their settings.
const memberFormSettings = (data: TServiceForm) => ({ ...data.oauthSettings, redirectUri: "" });

// An MCP service sends only what differs from a blank provider, so one whose members discover from its server keeps
// doing so. An HTTP service sends its whole provider.
const memberOAuthCredential = (data: TServiceForm): TAgentVaultOauthCredentialInput => {
  const settings = memberFormSettings(data);
  const provider =
    data.serviceType === AgentVaultServiceType.Mcp
      ? (buildOAuthVariableSettingsUpdate(BLANK_OAUTH_SETTINGS, settings) ?? {})
      : buildOAuthVariableSettings(settings);
  return { ...MEMBER_OAUTH, ...provider, ...typedClientSecret(settings) };
};

/** Whether this save changes how a member-provided OAuth service's members sign in, which ends their connections. */
const isMemberOAuthSignInChanged = (data: TServiceForm, service?: TAgentVaultService | null) => {
  const stored = storedMemberOAuthSettings(service);
  const settings = memberFormSettings(data);
  return (
    !stored ||
    isOAuthVariableSignInChanged(stored, settings) ||
    Boolean(typedClientSecret(settings).clientSecret)
  );
};

/**
 * Only the settings that changed, so an edit that leaves them alone keeps the stored tokens, or every member's
 * connection. Switching between the service's own sign-in and its members' sends the whole provider.
 */
const oauthSettingsCredentialPatch = (
  data: TServiceForm,
  service: TAgentVaultService | null
): TAgentVaultOauthCredentialInput | undefined => {
  const wasMemberProvided = isMemberProvidedOAuthService(service);
  if (isCredentialMemberProvided(data)) {
    const stored = storedMemberOAuthSettings(service);
    if (!wasMemberProvided || !stored) return memberOAuthCredential(data);
    const settings = memberFormSettings(data);
    const update = buildOAuthVariableSettingsUpdate(stored, settings);
    const secret = typedClientSecret(settings);
    if (!update && !secret.clientSecret) return undefined;
    return { ...MEMBER_OAUTH, ...update, ...secret };
  }
  const stored = storedOAuthSettings(service);
  if (!stored || newOAuthAuthorizationId(data) || wasMemberProvided) {
    const credential = ownOAuthCredential(data);
    return wasMemberProvided ? { ...credential, memberProvidedFields: [] } : credential;
  }
  const update = buildOAuthVariableSettingsUpdate(stored, data.oauthSettings);
  const secret = typedClientSecret(data.oauthSettings);
  if (!update && !secret.clientSecret) return undefined;
  return { type: AgentVaultCredentialType.OAuth, ...update, ...secret };
};

const buildOAuthSettingsCredential = (data: TServiceForm) =>
  isCredentialMemberProvided(data) ? memberOAuthCredential(data) : ownOAuthCredential(data);

// A member-provided field is sent without a value: each member sets their own.
const buildHttpCredential = (
  data: TServiceForm
): TAgentVaultCredentialInput | TAgentVaultOauthCredentialInput => {
  if (data.credentialType === AgentVaultCredentialType.OAuth) {
    return isOAuthVariableCredential(data)
      ? { type: AgentVaultCredentialType.OAuth, variable: data.oauthVariableKey }
      : buildOAuthSettingsCredential(data);
  }
  if (data.credentialType === AgentVaultCredentialType.Passthrough) {
    return { type: AgentVaultCredentialType.Passthrough };
  }
  if (data.credentialType === AgentVaultCredentialType.Basic) return buildBasicCredential(data);
  return buildBearerCredential(data);
};

// A field left at the sentinel is omitted so the stored value is kept. A bearer token can never be
// empty, so an empty one is omitted too, where an empty Basic half clears that half.
const buildHttpCredentialPatch = (data: TServiceForm): TAgentVaultCredentialUpdate => {
  const { bearer, basic, isMemberProvided } = memberFieldsOf(data);
  if (data.credentialType === AgentVaultCredentialType.Passthrough) {
    return { type: AgentVaultCredentialType.Passthrough };
  }
  const isSecretUntouched = data.secret === UNCHANGED_SECRET;

  if (data.credentialType === AgentVaultCredentialType.Basic) {
    return {
      type: AgentVaultCredentialType.Basic,
      username:
        isMemberProvided(AgentVaultVariableReferenceField.CredentialUsername) ||
        data.username === UNCHANGED_SECRET
          ? undefined
          : (data.username ?? ""),
      password:
        isMemberProvided(AgentVaultVariableReferenceField.CredentialValue) || isSecretUntouched
          ? undefined
          : (data.secret ?? ""),
      memberProvidedFields: basic
    };
  }
  return {
    type: AgentVaultCredentialType.Bearer,
    headerName: data.headerName || "Authorization",
    headerPrefix: data.headerPrefix ?? "",
    value: bearer.length || isSecretUntouched || !data.secret ? undefined : data.secret,
    memberProvidedFields: bearer
  };
};

const buildMcpCredential = (data: TServiceForm) => {
  if (data.credentialType !== AgentVaultCredentialType.OAuth) return buildBearerCredential(data);
  if (isOAuthVariableCredential(data)) {
    return { type: AgentVaultCredentialType.OAuth as const, variable: data.oauthVariableKey };
  }
  return buildOAuthSettingsCredential(data);
};

// A member-provided service with a new server URL alone keeps its settings, and the server rebinds its members.
const buildMcpCredentialPatch = (
  data: TServiceForm,
  service: TAgentVaultService | null
): TAgentVaultCredentialUpdate | undefined => {
  if (data.credentialType !== AgentVaultCredentialType.OAuth) return buildHttpCredentialPatch(data);
  if (isOAuthVariableCredential(data)) return oauthVariableCredential(data, service);
  return oauthSettingsCredentialPatch(data, service);
};

const withCredential = (credential: TAgentVaultCredentialUpdate | undefined) =>
  credential ? { credential } : {};

const buildCustomHeaders = (data: TServiceForm) =>
  data.customHeaders.map((header) => ({
    ...(header.id ? { id: header.id } : {}),
    name: header.name,
    prefix: header.prefix,
    ...(header.value === UNCHANGED_SECRET ? {} : { value: header.value })
  }));

const buildSubstitutions = (data: TServiceForm) =>
  data.substitutions.map((substitution) => ({
    ...(substitution.id ? { id: substitution.id } : {}),
    placeholder: substitution.placeholder,
    surfaces: substitution.surfaces,
    ...(substitution.value === UNCHANGED_SECRET ? {} : { value: substitution.value })
  }));

const buildFormResponseMasking = (data: TServiceForm) =>
  buildResponseMasking({
    presets: data.maskPresets,
    patterns: data.maskPatterns,
    jsonKeys: data.maskJsonKeys
  });

const buildHttpFields = (data: TServiceForm) => ({
  name: data.name,
  hostPattern: data.hosts.join(","),
  allowedMethods: isAllMethods(data.methods) ? null : data.methods,
  allowedPathPrefixes: data.pathPrefixes.length ? data.pathPrefixes : null,
  customHeaders: buildCustomHeaders(data),
  substitutions: buildSubstitutions(data),
  responseMasking: buildFormResponseMasking(data)
});

const buildMcpConnection = (data: TServiceForm) => ({
  serverUrl: data.serverUrl.trim(),
  transport: data.transport,
  customHeaders: buildCustomHeaders(data)
});

const buildMcpFields = (data: TServiceForm) => ({
  name: data.name,
  ...buildMcpConnection(data),
  allowedTools: data.toolScope === McpToolScope.Selected ? data.allowedTools : null,
  responseMasking: buildFormResponseMasking(data)
});

const buildSshKeyCredential = (data: TServiceForm): TAgentVaultSshKeyCredentialInput => ({
  type: AgentVaultCredentialType.SshKey,
  username: (data.username ?? "").trim(),
  privateKey: data.sshPrivateKey.trim(),
  ...(data.sshCertificate.trim() ? { certificate: data.sshCertificate.trim() } : {})
});

// A part left at the sentinel, or emptied, keeps what is stored. Only Remove Certificate sends null.
const buildSshKeyCredentialPatch = (data: TServiceForm): TAgentVaultSshKeyCredentialUpdate => {
  const changed = (value: string | undefined) =>
    value === UNCHANGED_SECRET ? "" : (value ?? "").trim();
  const username = changed(data.username);
  const privateKey = changed(data.sshPrivateKey);
  const certificate = changed(data.sshCertificate);
  let certificatePatch: { certificate?: string | null } = {};
  if (data.sshCertificateRemoved) certificatePatch = { certificate: null };
  else if (certificate) certificatePatch = { certificate };
  return {
    type: AgentVaultCredentialType.SshKey,
    ...(username ? { username } : {}),
    ...(privateKey ? { privateKey } : {}),
    ...certificatePatch
  };
};

// The CA is left out while TLS is off: its field is hidden then, and leaving it out keeps a stored one for when TLS
// is turned back on. An emptied CA is null, which clears a stored one and is the same as none on create.
// The proxy reads the CA only while it verifies the certificate, so it is left out otherwise and a stored one is kept.
const buildNativeTls = (data: TServiceForm) => {
  if (!data.tlsEnabled) return { enabled: false, verify: data.tlsVerify };
  if (!data.tlsVerify) return { enabled: true, verify: false };
  return { enabled: true, verify: true, ca: data.tlsCa.trim() || null };
};

const buildNativeConnection = (data: TServiceForm, serviceType: TAgentVaultNativeServiceType) => ({
  name: data.name,
  host: data.host.trim(),
  port: Number(data.port.trim()),
  ...(hasDatabase(serviceType) ? { database: data.database.trim() } : {}),
  ...(hasTls(serviceType) ? { tls: buildNativeTls(data) } : {})
});

const withMcpGatewayAvailability = (
  data: TServiceForm,
  serviceType: TAgentVaultNativeServiceType
) =>
  servesMcpGatewayTools(serviceType)
    ? { availableThroughMcpGateways: data.availableThroughMcpGateways }
    : {};

const nativePortOf = (data: TServiceForm) =>
  data.nativePort.trim() ? Number(data.nativePort.trim()) : null;

// Left out when unchanged, so an edit that leaves the native port alone isn't recorded as changing it.
const withNativePortChange = (service: TAgentVaultService, data: TServiceForm) => {
  if (service.type !== AgentVaultServiceType.Clickhouse) return {};
  const next = nativePortOf(data);
  return next === (service.nativePort ?? null) ? {} : { nativePort: next };
};

// A service created from a bundle's page goes into that bundle in the same request.
const intoBundle = (accessBundleId?: string) =>
  accessBundleId ? { accessBundleIds: [accessBundleId] } : {};

const buildServiceHook = (data: TServiceForm): TAgentVaultServiceHookInput | null =>
  data.hook.hookId
    ? { name: data.hook.hookName, ...buildHookNarrowing(data.hook, data.serviceType) }
    : null;

const withNewHook = (data: TServiceForm) => {
  const hook = buildServiceHook(data);
  return hook ? { hook } : {};
};

// Left out when unchanged: setting or changing a hook needs the plan's hooks feature, so an edit that leaves it alone
// must not send it. A service read without its hook (a caller who can't read hooks) never has one to compare.
const withHookChange = (service: TAgentVaultService, data: TServiceForm) => {
  const next = buildServiceHook(data);
  const saved = service.hook ?? null;
  if (!next) return saved ? { hook: null } : {};
  // The saved narrowing goes through the form's shape too: a saved list of every method is no list once built.
  if (
    saved &&
    saved.id === data.hook.hookId &&
    sameHookNarrowing(buildHookNarrowing(hookNarrowingDraftOf(saved), data.serviceType), next)
  )
    return {};
  return { hook: next };
};

const buildNativeCreateRequest = (
  accessBundleId: string | undefined,
  data: TServiceForm,
  serviceType: TAgentVaultNativeServiceType
): TCreateAgentVaultServiceDTO => {
  const connection = buildNativeConnection(data, serviceType);
  if (serviceType === AgentVaultServiceType.Ssh) {
    return {
      ...intoBundle(accessBundleId),
      type: serviceType,
      ...connection,
      credential:
        data.credentialType === AgentVaultCredentialType.SshKey
          ? buildSshKeyCredential(data)
          : buildBasicCredential(data)
    };
  }
  if (serviceType === AgentVaultServiceType.Redis) {
    return {
      ...intoBundle(accessBundleId),
      type: serviceType,
      ...connection,
      credential: buildBasicCredential(data)
    };
  }
  if (serviceType === AgentVaultServiceType.Clickhouse) {
    const nativePort = nativePortOf(data);
    return {
      ...intoBundle(accessBundleId),
      type: serviceType,
      ...connection,
      ...(nativePort ? { nativePort } : {}),
      database: data.database.trim(),
      credential: buildBasicCredential(data)
    };
  }
  return {
    ...intoBundle(accessBundleId),
    type: serviceType,
    ...connection,
    database: data.database.trim(),
    ...withMcpGatewayAvailability(data, serviceType),
    credential: buildBasicCredential(data)
  };
};

const buildNativeCredentialPatch = (
  data: TServiceForm
): TAgentVaultCredentialUpdate | TAgentVaultSshKeyCredentialUpdate =>
  data.credentialType === AgentVaultCredentialType.SshKey
    ? buildSshKeyCredentialPatch(data)
    : buildHttpCredentialPatch(data);

export const buildCreateServiceRequest = (
  accessBundleId: string | undefined,
  data: TServiceForm
): TCreateAgentVaultServiceDTO => {
  const description = data.description.trim() || undefined;
  if (isNativeServiceType(data.serviceType)) {
    return {
      ...buildNativeCreateRequest(accessBundleId, data, data.serviceType),
      description,
      ...withNewHook(data)
    };
  }
  return data.serviceType === AgentVaultServiceType.Mcp
    ? {
        ...intoBundle(accessBundleId),
        type: AgentVaultServiceType.Mcp,
        ...buildMcpFields(data),
        description,
        credential: buildMcpCredential(data),
        ...withNewHook(data)
      }
    : {
        ...intoBundle(accessBundleId),
        type: AgentVaultServiceType.Http,
        ...buildHttpFields(data),
        description,
        credential: buildHttpCredential(data),
        ...withNewHook(data)
      };
};

export const buildUpdateServiceRequest = (
  service: TAgentVaultService,
  data: TServiceForm
): TUpdateAgentVaultServiceDTO => {
  // Null rather than left out, so clearing the field removes the saved description.
  const description = data.description.trim() || null;
  if (isNativeServiceType(data.serviceType)) {
    return {
      serviceId: service.id,
      type: data.serviceType,
      ...buildNativeConnection(data, data.serviceType),
      ...withNativePortChange(service, data),
      ...withMcpGatewayAvailability(data, data.serviceType),
      description,
      credential: buildNativeCredentialPatch(data),
      ...withHookChange(service, data)
    };
  }
  return data.serviceType === AgentVaultServiceType.Mcp
    ? {
        serviceId: service.id,
        type: AgentVaultServiceType.Mcp,
        ...buildMcpFields(data),
        description,
        ...withCredential(buildMcpCredentialPatch(data, service)),
        ...withHookChange(service, data)
      }
    : {
        serviceId: service.id,
        type: AgentVaultServiceType.Http,
        ...buildHttpFields(data),
        description,
        ...withCredential(
          (() => {
            if (data.credentialType !== AgentVaultCredentialType.OAuth) {
              return buildHttpCredentialPatch(data);
            }
            return isOAuthVariableCredential(data)
              ? oauthVariableCredential(data, service)
              : oauthSettingsCredentialPatch(data, service);
          })()
        ),
        ...withHookChange(service, data)
      };
};

/** The admin's own token or sign-in, used once to list the tools of a service whose members each provide theirs. */
export type TMcpToolsOwnCredential = { token: string } | { authorizationId: string };

// Sent as a credential the admin sets in full, which only the list call ever sees.
const ownToolsCredential = (
  data: TServiceForm,
  own: TMcpToolsOwnCredential
): TAgentVaultCredentialUpdate =>
  "authorizationId" in own
    ? { type: AgentVaultCredentialType.OAuth, authorizationId: own.authorizationId }
    : {
        ...bearerCredential(data),
        headerName: data.headerName || "Authorization",
        value: own.token,
        memberProvidedFields: []
      };

// An own sign-in sends only an authorization made for the current settings; without one the saved service's is used.
const listToolsCredential = (data: TServiceForm, service?: TAgentVaultService | null) => {
  if (isOAuthVariableCredential(data)) return oauthVariableCredential(data, service);
  if (data.credentialType === AgentVaultCredentialType.OAuth) {
    const authorizationId = newOAuthAuthorizationId(data);
    return authorizationId
      ? { type: AgentVaultCredentialType.OAuth as const, authorizationId }
      : undefined;
  }
  return buildMcpCredentialPatch(data, null);
};

// The credential and headers go as an update sends them, so on edit a value left untouched falls back to
// the saved service's.
export const buildListMcpToolsRequest = (
  projectId: string,
  service: TAgentVaultService | null | undefined,
  data: TServiceForm,
  own?: TMcpToolsOwnCredential
): TListAgentVaultMcpToolsDTO => ({
  projectId,
  ...(service ? { serviceId: service.id } : {}),
  ...buildMcpConnection(data),
  ...withCredential(own ? ownToolsCredential(data, own) : listToolsCredential(data, service))
});

const typedValuesNoun = (
  fields: TAgentVaultMemberProvidedField[],
  type: AgentVaultCredentialType
) => {
  const hasUsername = fields.includes(AgentVaultVariableReferenceField.CredentialUsername);
  const hasSecret = fields.includes(AgentVaultVariableReferenceField.CredentialValue);
  if (type !== AgentVaultCredentialType.Basic) return "token";
  if (hasUsername && hasSecret) return "username and password";
  return hasUsername ? "username" : "password";
};

const nextCredentialTail = (data: TServiceForm) => {
  const nextFields = data.memberProvidedFields;
  if (isOAuthVariableCredential(data)) {
    return data.oauthVariableKey
      ? `, and sessions will use the sign-in of the ${data.oauthVariableKey} variable.`
      : ", and sessions will use the sign-in of an OAuth variable.";
  }
  if (data.credentialType === AgentVaultCredentialType.OAuth) {
    return isCredentialMemberProvided(data)
      ? ". Each member has to connect their own account."
      : ", and sessions will use your account.";
  }
  if (data.credentialType === AgentVaultCredentialType.Passthrough) {
    return ", and the proxy will add no credential.";
  }
  if (nextFields.length) {
    return `. Each member has to set their own ${typedValuesNoun(nextFields, data.credentialType)}.`;
  }
  return ", and sessions will use the credential you set.";
};

export type TMembersClearedNotice = { title: string; description: string };

/**
 * What a save deletes that members (or the admin's own OAuth sign-in) depend on, so the admin is asked first. The
 * server applies the same rules whatever the client sends; this only names them before the save.
 */
export const membersClearedNotice = (
  data: TServiceForm,
  service?: TAgentVaultService | null
): TMembersClearedNotice | null => {
  if (!service) return null;
  const storedType = service.credential.type;
  const storedFields = storedMemberFields(service);
  const isMcp = data.serviceType === AgentVaultServiceType.Mcp;
  const typeChanged = storedType !== data.credentialType;
  const storedServerUrl = serverUrlOf(service);
  const storedHost = oauthProviderHostOf(service);
  const wasMemberOAuth = isMemberProvidedOAuthService(service);

  if (wasMemberOAuth) {
    const connectionsRemoved = "Remove Members' Connections?";
    if (typeChanged) {
      return {
        title: connectionsRemoved,
        description: `Every member's connection to ${storedHost} will be removed${nextCredentialTail(data)}`
      };
    }
    if (!isCredentialMemberProvided(data)) {
      return {
        title: connectionsRemoved,
        description: `Every member's connection to ${storedHost} will be removed${nextCredentialTail(data)}`
      };
    }
    const isServerChanged = isMcp && data.serverUrl.trim() !== storedServerUrl;
    if (isServerChanged || isMemberOAuthSignInChanged(data, service)) {
      return {
        title: connectionsRemoved,
        description: "Every member's connection will be removed. Each member has to connect again."
      };
    }
    return null;
  }

  if (
    storedType === AgentVaultCredentialType.OAuth &&
    !isOAuthVariableService(service) &&
    data.credentialType === AgentVaultCredentialType.OAuth &&
    isCredentialMemberProvided(data)
  ) {
    return {
      title: "Remove Your Connection?",
      description: `Your connection to ${storedHost} will be removed. Sessions can't use this service until each member connects their own account.`
    };
  }

  if (!storedFields.length) return null;
  if (typeChanged) {
    const noun = typedValuesNoun(storedFields, storedType);
    return {
      title: "Remove Members' Values?",
      description: `Every member's ${noun} for this service will be removed${nextCredentialTail(data)}`
    };
  }
  const takenBack = storedFields.filter((field) => !data.memberProvidedFields.includes(field));
  if (!takenBack.length) return null;
  const noun = typedValuesNoun(takenBack, storedType);
  return {
    title: "Remove Members' Values?",
    description: `Every member's ${noun} for this service will be removed, and sessions will use the ${noun} you set.`
  };
};
