import crypto from "node:crypto";

import { TAgentVaultServices } from "@app/db/schemas";
import { TAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/module";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultVariableActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory, TKeyStoreLock } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { OauthGrantType } from "@app/lib/auth/oauth";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, ConflictError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { TAgentVaultServiceDALFactory } from "../agent-vault-access-bundle/agent-vault-service-dal";
import { TAgentVaultPersonalValueDALFactory } from "../agent-vault-personal-value/agent-vault-personal-value-dal";
import { TAgentVaultSessionInlineServiceDALFactory } from "../agent-vault-session/agent-vault-session-inline-service-dal";
import {
  isManualOauthVariable,
  oauthVariableIssuerOf,
  oauthVariableSettingsFingerprintOf
} from "../agent-vault-variable/agent-vault-oauth-variable-fns";
import { TAgentVaultVariableDALFactory } from "../agent-vault-variable/agent-vault-variable-dal";
import {
  TAgentVaultOauthVariableConfig,
  TAgentVaultOauthVariableConnection,
  TAgentVaultOauthVariableSettings
} from "../agent-vault-variable/agent-vault-variable-types";
import {
  AgentVaultCredentialType,
  AgentVaultOauthAuthorizationStatus,
  AgentVaultOauthStatus,
  AgentVaultOauthVariableConnectMethod,
  AgentVaultServiceType,
  AgentVaultVariableType
} from "../agent-vault/agent-vault-enums";
import { TAgentVaultOwner } from "../agent-vault/agent-vault-owner-fns";
import { getServiceServerUrl } from "../agent-vault/agent-vault-service-type-fns";
import {
  manualOauthClient,
  OAUTH_CLIENT_ID_OR_DYNAMIC_MESSAGE,
  OAUTH_CLIENT_SECRET_NEEDS_ID_MESSAGE,
  OauthRegistrationError,
  registerOauthClient,
  TOauthClient
} from "./agent-vault-oauth-client-fns";
import {
  describeServer,
  discoverOauthServer,
  oauthSetupError,
  OFFLINE_ACCESS_SCOPE,
  TOauthDiscovery
} from "./agent-vault-oauth-discovery-fns";
import { agentVaultOauthHttpClient, TOauthHttpClient } from "./agent-vault-oauth-http-fns";
import {
  describeServiceOauthSettingsProblem,
  isServiceOauthClientChanged,
  oauthServiceSignInFingerprintOf,
  serviceOauthSettingsOf,
  signInSettingsForService,
  TOauthService
} from "./agent-vault-oauth-service-settings-fns";
import {
  buildAuthorizeUrl,
  decideRefresh,
  exchangeAuthorizationCode,
  expiresAtFrom,
  generatePkce,
  generateState,
  hashAccessToken,
  isClientRefusedError,
  isDeadLoginError,
  isMemberProvidedOauth,
  isOwnServiceOauth,
  isSameState,
  isServiceOauthNotConnected,
  isVariableOauth,
  memberOauthSetupOf,
  normalizeProviderText,
  oauthVariableIdOf,
  refreshAccessToken,
  TOKEN_REQUEST_BUDGET_MS,
  toResolvedOauthCredential,
  validateCallbackIssuer,
  validateCallbackIssuerOrigin,
  withTokenCompatibility
} from "./agent-vault-oauth-token-fns";
import {
  AgentVaultOauthClientAuthMethod,
  AgentVaultOauthRegistration,
  TAgentVaultOauthAuthorization,
  TAgentVaultOauthAuthorizationActor,
  TAgentVaultOauthAuthorizationErrorStatus,
  TAgentVaultOauthAuthorizationView,
  TAgentVaultOauthConfig,
  TAgentVaultOauthMemberConfig,
  TAgentVaultOauthSecret,
  TClaimAuthorizationDTO,
  TAgentVaultOauthServiceConfig,
  TAgentVaultOauthServiceNotConnectedConfig,
  TAgentVaultOauthServiceSettings,
  TCompleteAuthorizationDTO,
  TCompleteServiceAuthorizationDTO,
  TCompleteVariableAuthorizationDTO,
  TCreateAuthorizationDTO,
  TGetAuthorizationDTO,
  TRefreshServiceTokenDTO,
  TRefreshVariableTokenDTO,
  TReportMissingScopesDTO,
  TResolvedOauthCredential,
  TStartServiceAuthorizationDTO,
  TStartVariableAuthorizationDTO
} from "./agent-vault-oauth-types";

const AGENT_VAULT_OAUTH_AUTHORIZATION_TTL_SECONDS = 10 * 60;
const COMPLETE_LOCK_TTL_SECONDS = 60;
// Outlasts the holder's work: the token requests share a 7 second budget.
const REFRESH_LOCK_DURATION_MS = 15 * 1000;
// How long a refresh waits for a concurrent one of the same service before answering with whatever is stored.
// Resolve waits ~3s, since its own 4 second budget sends the stored token anyway. The proxy's refresh after a 401
// waits ~10s, so it outlasts the holder's 7 second token budget and gets the new token instead of the rejected one.
const RESOLVE_REFRESH_LOCK_SETTINGS = { retryCount: 12, retryDelay: 200, retryJitter: 50 };
const REJECTED_TOKEN_REFRESH_LOCK_SETTINGS = { retryCount: 48, retryDelay: 200, retryJitter: 50 };
// A refresh answers within this, under the proxy's 15 second timeout, so a waiter whose holder failed gets only the
// time left for its own token request, and skips it below the minimum.
const REFRESH_ANSWER_DEADLINE_MS = 13 * 1000;
const MIN_REFRESH_BUDGET_MS = 1000;
const AGENT_VAULT_OAUTH_CALLBACK_PATH = "/agent-vault/oauth/callback";

type TAgentVaultOauthServiceFactoryDep = {
  keyStore: Pick<
    TKeyStoreFactory,
    "getItemPrimary" | "setItemWithExpiry" | "setItemWithExpiryNX" | "deleteItem" | "ttl" | "acquireLock"
  >;
  kmsDataKeyService: TKmsDataKeyService;
  agentVaultServiceDAL: Pick<
    TAgentVaultServiceDALFactory,
    | "findByIdInProject"
    | "findBundlesForServices"
    | "findByIdPrimary"
    | "compareAndSwapCredential"
    | "addRequiredScopes"
    | "lockByIdInProject"
    | "updateById"
    | "transaction"
  >;
  agentVaultPersonalValueDAL: Pick<
    TAgentVaultPersonalValueDALFactory,
    "findOauthForOwner" | "compareAndSwapOauth" | "addRequiredScopes"
  >;
  accessBundlePermissionService: Pick<
    TAccessBundlePermissionService,
    "getAgentVaultPermission" | "getAccessBundlePermission"
  >;
  agentVaultVariableDAL: Pick<
    TAgentVaultVariableDALFactory,
    | "findByIdInProject"
    | "lockByIdInProject"
    | "updateById"
    | "transaction"
    | "findOauthByIdPrimary"
    | "compareAndSwapOauthConnection"
    | "addOauthRequiredScopesToConnection"
  >;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  agentVaultSessionInlineServiceDAL: Pick<
    TAgentVaultSessionInlineServiceDALFactory,
    "findOauthTokensByIdPrimary" | "compareAndSwapOauthTokens" | "addOauthRequiredScopes"
  >;
  http?: TOauthHttpClient;
};

export type TAgentVaultOauthServiceFactory = ReturnType<typeof agentVaultOauthServiceFactory>;

type TProjectCipher = Awaited<ReturnType<TKmsDataKeyService["createCipherPairWithDataKey"]>>;

type TLoadedOauthService = {
  // The row the tokens were read from, which every write is made against.
  rowId: string;
  config: TAgentVaultOauthConfig;
  secret: TAgentVaultOauthSecret;
  encryptedCredential: Buffer;
  // Null only for a database or SSH service, which never holds an OAuth credential.
  hostPattern: string | null;
  serverUrl: string | null;
};

// What a write is compared against: the row and sealed tokens a load returned, and where that row pointed.
type TOauthTokenSnapshot = Omit<TLoadedOauthService, "secret" | "config">;

// Where a refresh or scope report reads and writes the tokens: the service row, the personal value row of the member
// whose session asked, or the OAuth variable the service uses.
type TOauthTokenHolder = {
  lockKey: string;
  logLabel: string;
  // What issued the tokens, as a refresh's reason names it.
  server?: string;
  deadLoginMessage: (reason: string, refusal: { clientRefused: boolean; config: TAgentVaultOauthConfig }) => string;
  // Appended to a reason that names no recovery step, since the step differs for the service, a member and a variable.
  // Called after a load, so it can name what was loaded.
  reauthorizeStep: () => string;
  // Why a load found nothing, when the holder can tell more than the generic not-found message. Called after a load.
  notFoundMessage?: () => string | undefined;
  load: () => Promise<Omit<TLoadedOauthService, "secret"> | undefined>;
  swap: (args: {
    from: TOauthTokenSnapshot;
    secret?: Buffer;
    patch: Partial<TAgentVaultOauthConfig>;
    keepAdditionalScopesStatus?: boolean;
  }) => Promise<Omit<TLoadedOauthService, "secret" | "encryptedCredential"> | undefined>;
  addRequiredScopes: (args: {
    from: TOauthTokenSnapshot;
    rejectedTokenHash: string;
    requiredScopes: string[];
  }) => Promise<unknown>;
};

export const AGENT_VAULT_SERVICE_VARIABLE_CHANGED_MESSAGE =
  "This service's OAuth variable changed after the proxy last fetched it, so Infisical won't send the previous variable's token. The proxy picks up the change on its next poll.";

export const AGENT_VAULT_OAUTH_VARIABLE_CHANGED_MESSAGE =
  "The variable's sign-in settings changed after this sign-in started, so its tokens weren't saved. Start a new sign-in.";

export const AGENT_VAULT_OAUTH_SERVICE_CHANGED_MESSAGE =
  "The service's OAuth settings changed after this sign-in started, so its tokens weren't saved. Start a new sign-in.";

export const AGENT_VAULT_OAUTH_SERVICE_RECONNECTED_MESSAGE =
  "Another sign-in or save connected this service after this sign-in started, and that newer connection was kept. Start a new sign-in if you still want to replace it.";

// Endpoints discovery found but can't vouch for: guessed at the server's origin, or published under another issuer.
// Nothing is sent to them; they only prefill the variable's own endpoints, which someone checks first.
export type TOauthVariablePrefill = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  issuer: string | null;
  scopes: string[];
};

// A sign-in made ready to start, before the variable or service it is for is saved with it.
type TPreparedVariableSignIn = {
  record: Omit<TAgentVaultOauthAuthorization, "variableId">;
  authorizeUrl: string;
};

export type TVariableSignInStart = {
  // The server has no client registration (or refused one): set 'clientId' to your own OAuth app.
  registrationRequired: boolean;
  // Discovery found no endpoints it can trust: set the endpoints by hand, starting from `prefill`.
  manualSetupRequired: boolean;
  prefill: TOauthVariablePrefill | null;
  // Whether the server says it uses OAuth at all. A provider set up by hand counts as one.
  oauthAdvertised: boolean;
  // Where the provider sends the user back, to register with your OAuth app.
  redirectUri: string;
  prepared: TPreparedVariableSignIn | null;
};

// How a sign-in's messages name what it is for and the request fields its settings came from.
type TSignInSubject = { noun: "variable" | "service"; field: (name: string) => string };

const VARIABLE_SIGN_IN: TSignInSubject = { noun: "variable", field: (name) => `oauth.${name}` };
const SERVICE_SIGN_IN: TSignInSubject = { noun: "service", field: (name) => `credential.${name}` };

// What a finished sign-in wrote into a variable, for the audit log and analytics.
export type TOauthVariableConnected = {
  variableId: string;
  key: string;
  method: AgentVaultOauthVariableConnectMethod;
  issuer: string;
  scopes: string[];
};

// What a finished sign-in wrote into a saved service, for the audit log.
export type TOauthServiceConnected = {
  serviceId: string;
  name: string;
  method: AgentVaultOauthVariableConnectMethod.SignIn | AgentVaultOauthVariableConnectMethod.Reconnect;
  issuer: string;
  scopes: string[];
};

export const AGENT_VAULT_SERVICE_MOVED_MESSAGE =
  "This service's server changed after the proxy last fetched it, so Infisical won't send its credential to the old host. The proxy picks up the change on its next poll.";

// Names hosts only: a server URL's path or query can hold a key.
const assertAuthorizationServerUrl = (authorizedServerUrl: string, serviceServerUrl: string | null) => {
  if (authorizedServerUrl === serviceServerUrl) return;
  const authorizedHost = describeServer(authorizedServerUrl);
  if (!serviceServerUrl) {
    throw new BadRequestError({
      message: `This authorization is for the MCP server '${authorizedHost}', so it can't be used for an HTTP service. Authorize this service again.`
    });
  }
  const serviceHost = describeServer(serviceServerUrl);
  throw new BadRequestError({
    message:
      authorizedHost === serviceHost
        ? `This authorization is for a different server URL on '${serviceHost}' than the service uses. Authorize again for the new URL.`
        : `This authorization is for '${authorizedHost}', but the service's server is '${serviceHost}'. Authorize again for the new URL.`
  });
};

// An MCP service's tokens are bound to its server URL, since that is where they go. An HTTP service's are bound only to
// its OAuth settings, which a save checks separately.
const assertAuthorizationFitsService = (
  record: Pick<TAgentVaultOauthAuthorization, "serverUrl" | "serviceType">,
  serviceServerUrl: string | null
) => {
  if (record.serviceType !== AgentVaultServiceType.Http) {
    assertAuthorizationServerUrl(record.serverUrl, serviceServerUrl);
    return;
  }
  if (serviceServerUrl) {
    throw new BadRequestError({
      message:
        "This authorization was started for an HTTP service, so it can't be used for an MCP service. Authorize this service again."
    });
  }
};

export const OAUTH_SERVER_URL_NEEDS_AUTHORIZATION_MESSAGE =
  "This service is signed in to OAuth at its current server, so its server URL can only change along with a new sign-in. Reauthorize it, or send tokens for the new server.";

const AGENT_VAULT_REAUTHORIZED_DURING_SAVE_MESSAGE =
  "This service was reauthorized by another save while this one was in progress, and that newer connection was kept. Reload the service, then authorize again if you still want to replace it.";

// Run under the bundle lock against the row read there, since a save that landed after the first read may have
// moved the service or reauthorized it. A newer reauthorization wins over a stale one, so an older authorization
// can't swap the account the service acts as back. A refresh doesn't count: it keeps `authorizedAt`, and its
// rotated tokens are what this save replaces anyway. Returns the required scopes still to carry over, which are none
// when the new authorization is from another issuer: the sign-in didn't ask for them either.
export const checkOauthClaimUnderLock = ({
  authorizedServerUrl,
  authorizedServiceType,
  authorizedIssuer,
  lockedServerUrl,
  readOauth,
  lockedOauth
}: {
  authorizedServerUrl: string;
  authorizedServiceType?: AgentVaultServiceType;
  authorizedIssuer: string;
  lockedServerUrl: string | null;
  readOauth: Pick<TAgentVaultOauthConfig, "authorizedAt"> | undefined;
  lockedOauth: Pick<TAgentVaultOauthConfig, "authorizedAt" | "issuer" | "requiredScopes"> | undefined;
}) => {
  assertAuthorizationFitsService(
    { serverUrl: authorizedServerUrl, serviceType: authorizedServiceType },
    lockedServerUrl
  );
  if ((readOauth?.authorizedAt ?? null) !== (lockedOauth?.authorizedAt ?? null)) {
    throw new ConflictError({ message: AGENT_VAULT_REAUTHORIZED_DURING_SAVE_MESSAGE });
  }
  return lockedOauth?.issuer === authorizedIssuer ? lockedOauth.requiredScopes : [];
};

// For an edit that keeps the service's tokens, under the bundle lock: the server URL the save writes must still be
// the one those tokens were authorized for. A reauthorization for another server can commit between the first read
// and the lock, and merging this request's URL over it would send the new server's tokens to the old host.
export const checkOauthServerUnderLock = ({
  requestedServerUrl,
  readServerUrl,
  effectiveServerUrl,
  lockedOauth
}: {
  requestedServerUrl: string | undefined;
  readServerUrl: string | null;
  effectiveServerUrl: string | null;
  lockedOauth: { serverUrl: string | null };
}) => {
  const boundServerUrl = lockedOauth.serverUrl;
  if (!boundServerUrl || effectiveServerUrl === boundServerUrl) return;
  if (requestedServerUrl !== undefined && requestedServerUrl !== readServerUrl) {
    throw new BadRequestError({ message: OAUTH_SERVER_URL_NEEDS_AUTHORIZATION_MESSAGE });
  }
  const boundHost = describeServer(boundServerUrl);
  const effectiveHost = effectiveServerUrl ? describeServer(effectiveServerUrl) : null;
  throw new ConflictError({
    message:
      effectiveHost && effectiveHost !== boundHost
        ? `This service was reauthorized for '${boundHost}' while this save was in progress, so its server can't be set back to '${effectiveHost}'. Reload the service and save again.`
        : `This service was reauthorized for a different server URL on '${boundHost}' while this save was in progress. Reload the service and save again.`
  });
};

// Records written before identities could start a sign-in name only a user.
const actorOfRecord = (record: TAgentVaultOauthAuthorization): TAgentVaultOauthAuthorizationActor =>
  record.actor ?? { type: ActorType.USER, id: record.actorUserId ?? "" };

const isOwnRecord = (record: TAgentVaultOauthAuthorization, ctx: TGetAuthorizationDTO["ctx"], projectId: string) => {
  const actor = actorOfRecord(record);
  return record.projectId === projectId && ctx.principal.type === actor.type && ctx.principal.id === actor.id;
};

const VARIABLE_SIGN_IN_NOT_FOUND_MESSAGE =
  "This sign-in wasn't found. It may have expired (sign-in links last 10 minutes), been started by someone else, or already been used. Start a new sign-in.";

// A sign-in written into what it is for when it completes, a variable or a saved service, rather than claimed by a save.
const isWrittenOnCompletion = (record: TAgentVaultOauthAuthorization) =>
  Boolean(record.variableId) || Boolean(record.serviceWrite);

// A sign-in written on completion whose code was exchanged but whose tokens a failure that wasn't a refusal kept out of
// the variable or service. It holds them sealed, so completing it again writes them without redeeming the code twice.
const isUnwrittenVariableSignIn = (record: TAgentVaultOauthAuthorization) =>
  isWrittenOnCompletion(record) &&
  record.status === AgentVaultOauthAuthorizationStatus.Authorized &&
  Boolean(record.sealedCredential);

// An unwritten sign-in reads as pending: what it is for isn't connected yet.
const toView = (record: TAgentVaultOauthAuthorization): TAgentVaultOauthAuthorizationView => {
  const status = isUnwrittenVariableSignIn(record) ? AgentVaultOauthAuthorizationStatus.Pending : record.status;
  return {
    id: record.id,
    status,
    error: record.error,
    scopes: status === AgentVaultOauthAuthorizationStatus.Authorized ? record.grantedScopes : record.requestedScopes
  };
};

export const agentVaultOauthServiceFactory = ({
  keyStore,
  kmsDataKeyService,
  agentVaultServiceDAL,
  agentVaultPersonalValueDAL,
  accessBundlePermissionService,
  agentVaultVariableDAL,
  projectDAL,
  agentVaultSessionInlineServiceDAL,
  http = agentVaultOauthHttpClient
}: TAgentVaultOauthServiceFactoryDep) => {
  const getProjectCipher = (projectId: string) =>
    kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.SecretManager, projectId });

  const sealWith = ({ encryptor }: TProjectCipher, value: unknown) =>
    encryptor({ plainText: Buffer.from(JSON.stringify(value)) }).cipherTextBlob;

  const openWith = <T>({ decryptor }: TProjectCipher, blob: Buffer): T =>
    JSON.parse(decryptor({ cipherTextBlob: blob }).toString("utf-8")) as T;

  const seal = async (projectId: string, value: unknown) => sealWith(await getProjectCipher(projectId), value);

  const open = async <T>(projectId: string, blob: Buffer): Promise<T> =>
    openWith<T>(await getProjectCipher(projectId), blob);

  const redirectUri = () => {
    const { SITE_URL } = getConfig();
    if (!SITE_URL) {
      throw new BadRequestError({
        message:
          "OAuth needs this Infisical instance's SITE_URL to be set, since it is the redirect URI. Ask your administrator to set it."
      });
    }
    return `${SITE_URL}${AGENT_VAULT_OAUTH_CALLBACK_PATH}`;
  };

  const saveAuthorization = (record: TAgentVaultOauthAuthorization) =>
    keyStore.setItemWithExpiry(
      KeyStorePrefixes.AgentVaultOauthAuthorization(record.id),
      AGENT_VAULT_OAUTH_AUTHORIZATION_TTL_SECONDS,
      JSON.stringify(record)
    );

  const loadAuthorization = async (authorizationId: string) => {
    const raw = await keyStore.getItemPrimary(KeyStorePrefixes.AgentVaultOauthAuthorization(authorizationId));
    return raw ? { record: JSON.parse(raw) as TAgentVaultOauthAuthorization, raw } : null;
  };

  // Only its creator in the original project can see, complete or claim one. A different user or tenant gets
  // the same 404 as an unknown id.
  const loadOwnStoredAuthorization = async (
    authorizationId: string,
    ctx: TGetAuthorizationDTO["ctx"],
    projectId: string
  ) => {
    const stored = await loadAuthorization(authorizationId);
    if (!stored || !isOwnRecord(stored.record, ctx, projectId)) {
      throw new NotFoundError({
        message: `Authorization with ID '${authorizationId}' not found. It may have expired or was already used. Authorize the service again.`
      });
    }
    return stored;
  };

  const loadOwnAuthorization = async (authorizationId: string, ctx: TGetAuthorizationDTO["ctx"], projectId: string) =>
    (await loadOwnStoredAuthorization(authorizationId, ctx, projectId)).record;

  // Who a variable sign-in belongs to. A machine identity can start one: the link is for an end user, who signs in
  // through the identity's own callback.
  const authorizationActorOf = (ctx: TStartVariableAuthorizationDTO["ctx"]): TAgentVaultOauthAuthorizationActor => {
    const { principal } = ctx;
    if (principal.type !== ActorType.USER && principal.type !== ActorType.IDENTITY) {
      throw new BadRequestError({ message: "Only a user or a machine identity can start a sign-in." });
    }
    return { type: principal.type, id: principal.id };
  };

  /**
   * Everything a sign-in needs before the variable or service it is for is saved with it: the provider's endpoints
   * (from the settings, or from discovery), a client, and the scopes to ask for. Endpoints discovery only guessed, or
   * found under another issuer, are never sent anything: no registration and no authorize URL. They come back as
   * `prefill` for someone to check and save. Network calls only; nothing is written.
   */
  const prepareSignIn = async ({
    projectId,
    ctx,
    settings,
    connection,
    encryptedValue,
    clientSecret: requestedClientSecret,
    subject,
    callbackOverride
  }: {
    projectId: string;
    ctx: TStartVariableAuthorizationDTO["ctx"];
    settings: TAgentVaultOauthVariableSettings;
    connection: Pick<TAgentVaultOauthConfig, "issuer" | "requiredScopes"> | null;
    // Sealed with the project cipher, holding the client secret stored with the settings' current client, if any.
    encryptedValue: Buffer | null;
    clientSecret?: string;
    subject: TSignInSubject;
    // Infisical's callback page, for a sign-in the dashboard finishes whatever redirect URI the settings name.
    callbackOverride?: string;
  }): Promise<TVariableSignInStart> => {
    const { noun } = subject;
    const actor = authorizationActorOf(ctx);
    if (actor.type === ActorType.IDENTITY && !settings.redirectUri) {
      throw new BadRequestError({
        message: `A machine identity's sign-in finishes at its own callback, so set '${subject.field("redirectUri")}' on the ${noun} before signing in.`,
        details: { field: subject.field("redirectUri") }
      });
    }
    const callbackUri = callbackOverride ?? settings.redirectUri ?? redirectUri();
    const notReady = (outcome: Partial<TVariableSignInStart>): TVariableSignInStart => ({
      registrationRequired: false,
      manualSetupRequired: false,
      prefill: null,
      oauthAdvertised: true,
      redirectUri: callbackUri,
      prepared: null,
      ...outcome
    });

    if (requestedClientSecret && !settings.clientId) {
      throw new BadRequestError({
        message: `This ${noun} registers a new client at each sign-in, so it takes no client secret. Set '${subject.field("clientId")}' to sign in with your own OAuth app.`,
        details: { field: "clientSecret" }
      });
    }

    const manual = isManualOauthVariable(settings);
    // Only names the host in messages when the variable is set up by hand.
    const serverUrl = settings.serverUrl ?? settings.authorizationEndpoint!;
    let provider: Pick<
      TOauthDiscovery,
      | "issuer"
      | "issParameterSupported"
      | "authorizationEndpoint"
      | "tokenEndpoint"
      | "registrationEndpoint"
      | "scopes"
      | "tokenEndpointAuthMethodsSupported"
      | "grantTypesSupported"
      | "compatibility"
    > & { resource: string | null };
    let oauthAdvertised = true;
    if (manual) {
      provider = {
        issuer: oauthVariableIssuerOf(settings)!,
        issParameterSupported: false,
        authorizationEndpoint: settings.authorizationEndpoint!,
        tokenEndpoint: settings.tokenEndpoint!,
        registrationEndpoint: null,
        resource: settings.resource,
        scopes: [],
        tokenEndpointAuthMethodsSupported: null,
        grantTypesSupported: null,
        compatibility: []
      };
    } else {
      const discovery = await discoverOauthServer(http, serverUrl, undefined, {
        allowIssuerMismatch: true,
        issuerFromServerPath: true
      });
      if (discovery.endpointsGuessed || discovery.issuerMismatch) {
        return notReady({
          manualSetupRequired: true,
          oauthAdvertised: discovery.oauthAdvertised,
          prefill: {
            authorizationEndpoint: discovery.authorizationEndpoint,
            tokenEndpoint: discovery.tokenEndpoint,
            issuer: discovery.issuerMismatch ? discovery.issuerMismatch.advertisedIssuer : discovery.issuer,
            scopes: discovery.scopes
          }
        });
      }
      provider = discovery;
      oauthAdvertised = discovery.oauthAdvertised;
    }

    // A reconnect keeps the secret stored with the tokens it replaces, or with the settings before any sign-in. A change
    // of client, or of where its token endpoint is or is found, deletes that secret, so a stored one belongs to the
    // current client. It is still only sent to the issuer it was used with.
    const storedClientSecret =
      settings.clientId && encryptedValue && !requestedClientSecret
        ? (await open<{ clientSecret?: string }>(projectId, encryptedValue)).clientSecret
        : undefined;
    // Signing in without it would fail only after the person has logged in at the provider.
    if (
      storedClientSecret &&
      connection &&
      connection.issuer !== provider.issuer &&
      settings.tokenEndpointAuthMethod !== AgentVaultOauthClientAuthMethod.None
    ) {
      throw new BadRequestError({
        message:
          "The provider now signs in through a different issuer, so the saved client secret wasn't sent. Enter it again to continue.",
        details: { field: "clientSecret" }
      });
    }
    const clientSecret = requestedClientSecret ?? storedClientSecret;

    const scopes = settings.scopes.length ? settings.scopes : provider.scopes;
    // A discovered server that lists no scopes gets a sign-in without a scope parameter, as a service's own does.
    if (!scopes.length && manual) {
      throw new BadRequestError({
        message: `'${describeServer(serverUrl)}' doesn't list the scopes a sign-in can ask for. Add at least one scope to the ${noun}'s settings.`,
        details: { field: subject.field("scopes") }
      });
    }
    // Scopes a service reported missing are asked for again, at the issuer they were reported for.
    const requestedScopes = [
      ...new Set([
        ...scopes,
        ...(connection && connection.issuer === provider.issuer ? connection.requiredScopes : []),
        ...(provider.scopes.includes(OFFLINE_ACCESS_SCOPE) ? [OFFLINE_ACCESS_SCOPE] : [])
      ])
    ];

    let client: TOauthClient;
    let registration: AgentVaultOauthRegistration;
    const compatibility = [...provider.compatibility];
    if (settings.clientId) {
      const method = settings.tokenEndpointAuthMethod;
      if (method && method !== AgentVaultOauthClientAuthMethod.None && !clientSecret) {
        throw new BadRequestError({
          message: `The ${noun}'s 'tokenEndpointAuthMethod' is '${method}', which needs your OAuth app's client secret. Send 'clientSecret' to start the sign-in.`,
          details: { field: "clientSecret", required: true }
        });
      }
      // Dropped silently, the provider would answer with "invalid client", which reads like a wrong secret.
      if (method === AgentVaultOauthClientAuthMethod.None && requestedClientSecret) {
        throw new BadRequestError({
          message: `The ${noun}'s 'tokenEndpointAuthMethod' is 'none', so its OAuth app has no client secret. Leave 'clientSecret' out, or change the method.`,
          details: { field: "clientSecret" }
        });
      }
      client = method
        ? {
            clientId: settings.clientId,
            ...(method === AgentVaultOauthClientAuthMethod.None ? {} : { clientSecret }),
            tokenEndpointAuthMethod: method
          }
        : manualOauthClient({
            clientId: settings.clientId,
            clientSecret,
            tokenEndpointAuthMethodsSupported: provider.tokenEndpointAuthMethodsSupported
          });
      registration = AgentVaultOauthRegistration.Manual;
    } else {
      if (!provider.registrationEndpoint) return notReady({ registrationRequired: true, oauthAdvertised });
      const clientName = settings.clientName ?? (await projectDAL.findById(projectId))?.name ?? undefined;
      try {
        const registered = await registerOauthClient({
          http,
          serverUrl,
          registrationEndpoint: provider.registrationEndpoint,
          redirectUri: callbackUri,
          grantTypesSupported: provider.grantTypesSupported,
          tokenEndpointAuthMethodsSupported: provider.tokenEndpointAuthMethodsSupported,
          clientName
        });
        client = registered.client;
        compatibility.push(...registered.compatibility);
        registration = AgentVaultOauthRegistration.Dynamic;
      } catch (error) {
        if (!(error instanceof OauthRegistrationError)) throw error;
        logger.warn(
          `agentVaultOauth: client registration failed [projectId=${projectId}] [server=${describeServer(serverUrl)}] [error=${error.message}]`
        );
        if (error.status === null || error.status === 429 || error.status >= 500) {
          throw oauthSetupError(serverUrl, `${error.message} Try again in a few minutes.`);
        }
        return notReady({ registrationRequired: true, oauthAdvertised });
      }
    }

    const id = crypto.randomUUID();
    const state = generateState(id);
    const { codeVerifier, codeChallenge } = generatePkce();
    const sealedPending = await seal(projectId, { codeVerifier, clientSecret: client.clientSecret });
    const record: TPreparedVariableSignIn["record"] = {
      id,
      projectId,
      serviceId: null,
      actor,
      ...(actor.type === ActorType.USER ? { actorUserId: actor.id } : {}),
      serverUrl,
      state,
      redirectUri: callbackUri,
      status: AgentVaultOauthAuthorizationStatus.Pending,
      error: null,
      issuer: provider.issuer,
      issParameterSupported: provider.issParameterSupported,
      ...(manual && !settings.issuer ? { issuerOriginOnly: true } : {}),
      authorizationEndpoint: provider.authorizationEndpoint,
      tokenEndpoint: provider.tokenEndpoint,
      resource: provider.resource,
      clientId: client.clientId,
      registration,
      tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
      compatibility: [...new Set(compatibility)],
      requestedScopes,
      grantedScopes: [],
      expiresAt: null,
      accessTokenHash: null,
      sealedPending: sealedPending.toString("base64"),
      sealedCredential: null
    };
    return notReady({
      oauthAdvertised,
      prepared: {
        record,
        authorizeUrl: buildAuthorizeUrl({
          authorizationEndpoint: record.authorizationEndpoint,
          clientId: client.clientId,
          redirectUri: callbackUri,
          codeChallenge,
          state,
          resource: record.resource,
          scopes: requestedScopes
        })
      }
    });
  };

  /**
   * A member's own sign-in to a service that leaves it to members, with the provider settings an admin saved on the
   * service. Every member signs in with the admin's client, or registers their own where the provider allows it. It is
   * claimed later as the member's personal value, never written into the service.
   */
  const startMemberSettingsSignIn = async ({
    service,
    projectId,
    ctx
  }: {
    service: TAgentVaultServices;
    projectId: string;
    ctx: TCreateAuthorizationDTO["ctx"];
  }) => {
    const memberConfig = service.credentialConfig as TAgentVaultOauthMemberConfig;
    if (!memberConfig.settings) {
      throw new BadRequestError({
        message: `The service '${service.name}' has no OAuth settings for members to sign in with. Ask a project admin to set them up in the service's settings.`
      });
    }
    const settings = signInSettingsForService(memberConfig.settings, service);
    const server = settings.serverUrl ?? settings.authorizationEndpoint!;
    const previous = await agentVaultPersonalValueDAL.findOauthForOwner({
      serviceId: service.id,
      owner: { userId: ctx.principal.id }
    });
    const adminClientSecret =
      settings.clientId &&
      settings.tokenEndpointAuthMethod !== AgentVaultOauthClientAuthMethod.None &&
      service.encryptedCredential
        ? (await open<{ clientSecret?: string }>(projectId, service.encryptedCredential)).clientSecret
        : undefined;
    const { prepared, ...start } = await prepareSignIn({
      projectId,
      ctx,
      settings,
      connection: previous ? (previous.oauthConfig as TAgentVaultOauthConfig) : null,
      encryptedValue: null,
      clientSecret: adminClientSecret,
      subject: SERVICE_SIGN_IN,
      callbackOverride: redirectUri()
    });
    if (!prepared) {
      throw oauthSetupError(
        server,
        start.manualSetupRequired
          ? "Infisical couldn't confirm where the provider's sign-in lives. Ask a project admin to enter the authorization and token URLs under Advanced OAuth options in the service's settings."
          : "the provider didn't let Infisical register a client for your sign-in. Ask a project admin to set the service up with their own OAuth app."
      );
    }
    // The admin's client was registered at the issuer the service was set up with, and nowhere else.
    if (
      memberConfig.registration === AgentVaultOauthRegistration.Manual &&
      prepared.record.issuer !== memberConfig.issuer
    ) {
      throw oauthSetupError(
        server,
        "the provider now signs in through a different issuer than the one this service's OAuth app was set up for. Ask a project admin to save the service's OAuth settings again."
      );
    }
    const record: TAgentVaultOauthAuthorization = {
      ...prepared.record,
      serviceId: service.id,
      serviceType: service.type as AgentVaultServiceType,
      serverUrl: getServiceServerUrl(service.config) ?? prepared.record.serverUrl,
      personal: true,
      memberSetup: memberOauthSetupOf(service)
    };
    await saveAuthorization(record);
    return { ...start, authorization: { id: record.id, authorizeUrl: prepared.authorizeUrl } };
  };

  const createAuthorization = async ({
    projectId,
    ctx,
    serverUrl: requestedServerUrl,
    serviceId,
    clientId: requestedClientId,
    clientSecret: requestedClientSecret,
    registration: requestedRegistration,
    personal
  }: TCreateAuthorizationDTO) => {
    const { permission, accessBundleIds, grantedServiceIds } =
      await accessBundlePermissionService.getAccessBundlePermission({ actor: ctx, projectId });
    // A member's own sign-in needs only the reach to use the service; connecting the service itself is an admin's job.
    permission.assert({
      action: personal
        ? ProjectPermissionAgentVaultAccessBundleActions.Read
        : ProjectPermissionAgentVaultAccessBundleActions.Edit,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });

    if (ctx.principal.type !== ActorType.USER) {
      throw new BadRequestError({
        message: "Only a user can authorize an OAuth connection, since it needs a browser."
      });
    }
    const serverUrlMissing = () =>
      new BadRequestError({
        message: "Send the MCP server's 'serverUrl', or the service's OAuth 'settings'.",
        details: { field: "serverUrl" }
      });
    // A member's own sign-in to an HTTP service uses the settings saved on it, so it names no server.
    if (!requestedServerUrl && !(personal && serviceId)) throw serverUrlMissing();
    if (personal && !serviceId) {
      throw new BadRequestError({
        message: "Send the serviceId of the service you're connecting your own account to."
      });
    }
    if (personal && (requestedClientId || requestedClientSecret || requestedRegistration)) {
      throw new BadRequestError({
        message:
          "Leave out clientId, clientSecret and registration when personal is true. Every member signs in with the client the service's admin set up."
      });
    }
    let clientId = requestedClientId;
    let clientSecret = requestedClientSecret;
    if (clientSecret && !clientId) {
      throw new BadRequestError({ message: OAUTH_CLIENT_SECRET_NEEDS_ID_MESSAGE });
    }
    if (clientId && requestedRegistration === AgentVaultOauthRegistration.Dynamic) {
      throw new BadRequestError({
        message: OAUTH_CLIENT_ID_OR_DYNAMIC_MESSAGE
      });
    }

    let stored: { config: TAgentVaultOauthConfig; clientSecret?: string } | null = null;
    let memberConfig: TAgentVaultOauthMemberConfig | null = null;
    let memberSetup: string | undefined;
    if (serviceId) {
      const service = await agentVaultServiceDAL.findByIdInProject({ id: serviceId, projectId });
      // A member reaches a service through a grant on it or any bundle it is in. One they can't reach reads like one that
      // doesn't exist.
      const reachable =
        service &&
        (!accessBundleIds ||
          grantedServiceIds?.includes(service.id) ||
          ((await agentVaultServiceDAL.findBundlesForServices([service.id], accessBundleIds)).get(service.id) ?? [])
            .length > 0);
      if (!service || !reachable) throw new NotFoundError({ message: `Service with ID '${serviceId}' not found` });
      if (service.type !== AgentVaultServiceType.Mcp && service.type !== AgentVaultServiceType.Http) {
        throw new BadRequestError({
          message: `The service '${service.name}' is a ${service.type.toUpperCase()} service, which doesn't use OAuth.`
        });
      }
      const isHttp = service.type === AgentVaultServiceType.Http;
      if (personal && !isMemberProvidedOauth(service)) {
        throw new BadRequestError({
          message: `The service '${service.name}' doesn't leave its OAuth sign-in to members, so there is nothing of your own to connect.`
        });
      }
      if (isHttp && !personal) {
        throw new BadRequestError({
          message: `The service '${service.name}' is an HTTP service, which signs in with its OAuth settings. Send 'serviceType' and 'settings'.`
        });
      }
      if (isHttp && requestedServerUrl) {
        throw new BadRequestError({
          message: "An HTTP service has no server URL. Leave 'serverUrl' out.",
          details: { field: "serverUrl" }
        });
      }
      if (!isHttp) {
        if (!requestedServerUrl) throw serverUrlMissing();
        if (personal) assertAuthorizationServerUrl(requestedServerUrl, getServiceServerUrl(service.config));
      }
      if (personal && (isHttp || (service.credentialConfig as TAgentVaultOauthMemberConfig).settings)) {
        return startMemberSettingsSignIn({ service, projectId, ctx });
      }
      if (personal) {
        memberConfig = service.credentialConfig as TAgentVaultOauthMemberConfig;
        memberSetup = memberOauthSetupOf(service);
        // Every member signs in with the admin-entered client, when there is one.
        if (memberConfig.registration === AgentVaultOauthRegistration.Manual && memberConfig.clientId) {
          clientId = memberConfig.clientId;
          clientSecret = service.encryptedCredential
            ? (await open<{ clientSecret?: string }>(projectId, service.encryptedCredential)).clientSecret
            : undefined;
        }
        // The member's previous sign-in, for its scopes and, if registration fails, its client.
        const previous = await agentVaultPersonalValueDAL.findOauthForOwner({
          serviceId: service.id,
          owner: { userId: ctx.principal.id }
        });
        if (previous) {
          const secret = await open<TAgentVaultOauthSecret>(projectId, previous.encryptedValue);
          stored = { config: previous.oauthConfig as TAgentVaultOauthConfig, clientSecret: secret.clientSecret };
        }
      } else if (isOwnServiceOauth(service) && !isServiceOauthNotConnected(service) && service.encryptedCredential) {
        const secret = await open<TAgentVaultOauthSecret>(projectId, service.encryptedCredential);
        stored = { config: service.credentialConfig as TAgentVaultOauthConfig, clientSecret: secret.clientSecret };
      }
    }

    if (!requestedServerUrl) throw serverUrlMissing();
    const serverUrl = requestedServerUrl;
    const callbackUri = redirectUri();
    const discovery = await discoverOauthServer(http, serverUrl);
    const compatibility = [...discovery.compatibility];
    // The admin-entered client was registered at the issuer the service was set up with, and nowhere else.
    if (memberConfig?.registration === AgentVaultOauthRegistration.Manual && discovery.issuer !== memberConfig.issuer) {
      throw oauthSetupError(
        serverUrl,
        "the server now signs in through a different issuer than the one this service's OAuth app was set up for. Ask a project admin to enter the OAuth app's client secret again in the service's settings, or the client ID and secret of an app registered with the new issuer."
      );
    }

    // A client is only ever used with the issuer it was registered at, and so are the scopes it was granted.
    const sameIssuerStored = stored && stored.config.issuer === discovery.issuer ? stored : null;
    // Switching a service from its own OAuth app back to automatic setup must not sign in with that app again.
    const reusableStored =
      requestedRegistration === AgentVaultOauthRegistration.Dynamic &&
      sameIssuerStored?.config.registration === AgentVaultOauthRegistration.Manual
        ? null
        : sameIssuerStored;

    let client: TOauthClient | null = null;
    let registration: AgentVaultOauthRegistration | null = null;
    let temporaryRegistrationError: OauthRegistrationError | null = null;
    if (clientId) {
      client = manualOauthClient({
        clientId,
        clientSecret,
        tokenEndpointAuthMethodsSupported: discovery.tokenEndpointAuthMethodsSupported
      });
      registration = AgentVaultOauthRegistration.Manual;
    } else if (
      reusableStored?.config.registration !== AgentVaultOauthRegistration.Manual &&
      discovery.registrationEndpoint
    ) {
      // Reauthorizing registers a fresh client rather than reusing the stored one, which the server may have dropped
      // (expired, or registered for an old SITE_URL), and then the sign-in would fail on the provider's page without
      // Infisical ever hearing back. Only a client entered by hand is kept, since nothing can register it again.
      try {
        const registered = await registerOauthClient({
          http,
          serverUrl,
          registrationEndpoint: discovery.registrationEndpoint,
          redirectUri: callbackUri,
          grantTypesSupported: discovery.grantTypesSupported,
          tokenEndpointAuthMethodsSupported: discovery.tokenEndpointAuthMethodsSupported
        });
        client = registered.client;
        compatibility.push(...registered.compatibility);
        registration = AgentVaultOauthRegistration.Dynamic;
      } catch (error) {
        if (!(error instanceof OauthRegistrationError)) throw error;
        // A guessed /register that isn't there means the server has no registration, not that it is broken.
        // Either way the fix is the same, an admin-entered client, so the caller is asked for one.
        if (!discovery.endpointsGuessed) {
          logger.warn(
            `agentVaultOauth: client registration failed [projectId=${projectId}] [server=${describeServer(serverUrl)}] [error=${error.message}]`
          );
          // An outage at an advertised endpoint says nothing about needing an admin-entered client.
          if (error.status === null || error.status === 429 || error.status >= 500) temporaryRegistrationError = error;
        }
      }
    }
    // The stored client is still worth trying when no fresh one could be registered.
    if (!client && reusableStored) {
      client = {
        clientId: reusableStored.config.clientId,
        clientSecret: reusableStored.clientSecret,
        tokenEndpointAuthMethod: reusableStored.config.tokenEndpointAuthMethod
      };
      registration = reusableStored.config.registration;
    }
    if (!client && temporaryRegistrationError) {
      throw oauthSetupError(serverUrl, `${temporaryRegistrationError.message} Try again in a few minutes.`);
    }
    // A member can't enter a client, so there is nothing to ask them for.
    if (personal && (!client || !registration)) {
      throw oauthSetupError(
        serverUrl,
        "the server didn't let Infisical register a client for your sign-in. Ask a project admin to set the service up with their own OAuth app."
      );
    }
    if (!client || !registration) {
      return {
        registrationRequired: true,
        oauthAdvertised: discovery.oauthAdvertised,
        redirectUri: callbackUri,
        authorization: null
      };
    }

    const storedScopes = sameIssuerStored
      ? [...new Set([...sameIssuerStored.config.grantedScopes, ...sameIssuerStored.config.requiredScopes])]
      : [];
    const requestedScopes = storedScopes.length
      ? [
          ...new Set([
            ...storedScopes,
            ...(discovery.scopes.includes(OFFLINE_ACCESS_SCOPE) ? [OFFLINE_ACCESS_SCOPE] : [])
          ])
        ]
      : discovery.scopes;

    const id = crypto.randomUUID();
    const state = generateState(id);
    const { codeVerifier, codeChallenge } = generatePkce();
    const sealedPending = await seal(projectId, { codeVerifier, clientSecret: client.clientSecret });

    const record: TAgentVaultOauthAuthorization = {
      id,
      projectId,
      serviceId: serviceId ?? null,
      ...(personal ? { personal: true, memberSetup } : {}),
      actor: { type: ActorType.USER, id: ctx.principal.id },
      actorUserId: ctx.principal.id,
      serverUrl,
      state,
      redirectUri: callbackUri,
      status: AgentVaultOauthAuthorizationStatus.Pending,
      error: null,
      issuer: discovery.issuer,
      issParameterSupported: discovery.issParameterSupported,
      authorizationEndpoint: discovery.authorizationEndpoint,
      tokenEndpoint: discovery.tokenEndpoint,
      resource: discovery.resource,
      clientId: client.clientId,
      registration,
      tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
      compatibility: [...new Set(compatibility)],
      requestedScopes,
      grantedScopes: [],
      expiresAt: null,
      accessTokenHash: null,
      sealedPending: sealedPending.toString("base64"),
      sealedCredential: null
    };
    await saveAuthorization(record);

    return {
      registrationRequired: false,
      oauthAdvertised: discovery.oauthAdvertised,
      redirectUri: callbackUri,
      authorization: {
        id,
        authorizeUrl: buildAuthorizeUrl({
          authorizationEndpoint: record.authorizationEndpoint,
          clientId: client.clientId,
          redirectUri: callbackUri,
          codeChallenge,
          state,
          resource: record.resource,
          scopes: requestedScopes
        })
      }
    };
  };

  // The non-secret half goes to credentialConfig and the record's sealed blob becomes encryptedCredential as is:
  // both are the project cipher over the same JSON shape, so nothing is opened to move it. A service's sign-in started
  // with settings keeps them; an HTTP service's tokens are recorded against the URL it discovered from, if any.
  const buildCredentialFromAuthorization = (
    record: TAgentVaultOauthAuthorization,
    { previousRequiredScopes = [] }: { previousRequiredScopes?: string[] } = {}
  ): { config: TAgentVaultOauthServiceConfig; encryptedCredential: Buffer } => {
    const now = new Date().toISOString();
    // A provider may grant less than was asked, so a scope the upstream demanded stays missing until it's granted.
    const requiredScopes = [...new Set(previousRequiredScopes)].filter(
      (scope) => !record.grantedScopes.includes(scope)
    );
    return {
      config: {
        type: AgentVaultCredentialType.OAuth,
        grantType: OauthGrantType.AuthorizationCode,
        serverUrl:
          record.serviceType === AgentVaultServiceType.Http
            ? (record.serviceSettings?.serverUrl ?? null)
            : record.serverUrl,
        issuer: record.issuer,
        authorizationEndpoint: record.authorizationEndpoint,
        tokenEndpoint: record.tokenEndpoint,
        resource: record.resource,
        clientId: record.clientId,
        registration: record.registration,
        tokenEndpointAuthMethod: record.tokenEndpointAuthMethod,
        compatibility: record.compatibility,
        requestedScopes: record.requestedScopes,
        grantedScopes: record.grantedScopes,
        requiredScopes,
        status: requiredScopes.length ? AgentVaultOauthStatus.NeedsAdditionalScopes : AgentVaultOauthStatus.Connected,
        expiresAt: record.expiresAt,
        accessTokenHash: record.accessTokenHash ?? "",
        authorizedAt: now,
        lastRefreshedAt: null,
        lastError: null,
        ...(record.serviceSettings ? { settings: record.serviceSettings } : {})
      },
      encryptedCredential: Buffer.from(record.sealedCredential!, "base64")
    };
  };

  // RFC 9207 section 2.4 first: a response from the wrong issuer is not trusted, its error text included. Then the
  // provider's own refusal, then the code exchange, a network call made outside any transaction.
  const exchangeCallback = async (
    record: TAgentVaultOauthAuthorization,
    {
      state,
      code,
      iss,
      error,
      errorDescription
    }: Pick<TCompleteAuthorizationDTO, "state" | "code" | "iss" | "error" | "errorDescription">
  ): Promise<
    | { ok: false; message: string }
    | {
        ok: true;
        result: Extract<Awaited<ReturnType<typeof exchangeAuthorizationCode>>, { ok: true }>;
        clientSecret?: string;
      }
  > => {
    const host = describeServer(record.serverUrl);
    const issuerProblem =
      record.issuerOriginOnly || record.issuerUnchecked
        ? validateCallbackIssuerOrigin({
            iss,
            authorizationEndpoint: record.authorizationEndpoint,
            serverUrl: record.serverUrl
          })
        : validateCallbackIssuer({
            iss,
            expectedIssuer: record.issuer,
            issParameterSupported: record.issParameterSupported,
            serverUrl: record.serverUrl
          });
    if (issuerProblem) return { ok: false, message: issuerProblem };
    if (error) {
      const providerError = normalizeProviderText(error, undefined, [code, state]);
      const detail =
        normalizeProviderText(errorDescription, undefined, [code, state]) || providerError || "no reason given";
      return {
        ok: false,
        message:
          providerError === "access_denied"
            ? `Access to '${host}' was denied, so nothing was connected.`
            : `'${host}' didn't authorize Infisical: ${detail}`
      };
    }
    if (!code) return { ok: false, message: `'${host}' sent no authorization code. Authorize again.` };

    const pending = await open<{ codeVerifier: string; clientSecret?: string }>(
      record.projectId,
      Buffer.from(record.sealedPending, "base64")
    );
    const result = await exchangeAuthorizationCode({
      http,
      issuer: record.issuer,
      tokenEndpoint: record.tokenEndpoint,
      clientId: record.clientId,
      clientSecret: pending.clientSecret,
      tokenEndpointAuthMethod: record.tokenEndpointAuthMethod,
      resource: record.resource,
      code,
      codeVerifier: pending.codeVerifier,
      redirectUri: record.redirectUri,
      requestedScopes: record.requestedScopes
    });
    if (!result.ok) return { ok: false, message: result.message };
    return { ok: true, result, clientSecret: pending.clientSecret };
  };

  const applyExchange = async (
    record: TAgentVaultOauthAuthorization,
    { result, clientSecret }: Extract<Awaited<ReturnType<typeof exchangeCallback>>, { ok: true }>
  ) => {
    const secret: TAgentVaultOauthSecret = {
      accessToken: result.tokens.accessToken,
      refreshToken: result.tokens.refreshToken,
      clientSecret
    };
    Object.assign(record, {
      sealedCredential: (await seal(record.projectId, secret)).toString("base64"),
      status: AgentVaultOauthAuthorizationStatus.Authorized,
      grantedScopes: result.tokens.scopes ?? record.requestedScopes,
      expiresAt: expiresAtFrom(result.tokens.expiresIn, new Date()),
      accessTokenHash: hashAccessToken(result.tokens.accessToken),
      compatibility: withTokenCompatibility(record.compatibility, {
        resourceDropped: result.resourceDropped,
        scopesCommaSeparated: result.tokens.scopesCommaSeparated
      }),
      ...(result.resourceDropped ? { resource: null } : {})
    });
  };

  const failRecord = (
    record: TAgentVaultOauthAuthorization,
    message: string,
    errorStatus: TAgentVaultOauthAuthorizationErrorStatus = "bad-request"
  ) => {
    Object.assign(record, {
      status: AgentVaultOauthAuthorizationStatus.Failed,
      error: normalizeProviderText(message),
      errorStatus,
      sealedCredential: null
    });
    logger.warn(
      `agentVaultOauth: authorization failed [authorizationId=${record.id}] [projectId=${record.projectId}] [server=${describeServer(record.serverUrl)}] [error=${record.error}]`
    );
  };

  /**
   * Writes an authorized variable sign-in into its variable. The caller must still be allowed to edit variables, and
   * the variable's sign-in settings must be the ones the sign-in started with (checked on the locked row), or the
   * tokens could belong to a provider or client an edit has since replaced. Nothing here calls the provider.
   */
  const writeVariableSignIn = async (
    record: TAgentVaultOauthAuthorization,
    ctx: TCompleteAuthorizationDTO["ctx"]
  ): Promise<TOauthVariableConnected> => {
    const variableId = record.variableId!;
    const { permission } = await accessBundlePermissionService.getAgentVaultPermission({
      actor: ctx,
      projectId: record.projectId
    });
    if (
      permission.cannot({
        action: ProjectPermissionAgentVaultVariableActions.Edit,
        subject: ProjectPermissionSub.AgentVaultVariables
      })
    ) {
      throw new ForbiddenRequestError({
        message: "You can no longer edit variables in this project, so this sign-in wasn't saved."
      });
    }
    // The completion returns the variable it connected.
    if (
      permission.cannot({
        action: ProjectPermissionAgentVaultVariableActions.Read,
        subject: ProjectPermissionSub.AgentVaultVariables
      })
    ) {
      throw new ForbiddenRequestError({
        message: "You can no longer read variables in this project, so this sign-in wasn't saved."
      });
    }

    return agentVaultVariableDAL.transaction(async (tx) => {
      const locked = await agentVaultVariableDAL.lockByIdInProject({ id: variableId, projectId: record.projectId }, tx);
      if (!locked || locked.type !== AgentVaultVariableType.OAuth || locked.userId || locked.identityId) {
        throw new NotFoundError({
          message: `Variable with ID '${variableId}' not found. It may have been deleted after this sign-in started.`
        });
      }
      const { settings, connection: previous, disconnects } = locked.oauthConfig as TAgentVaultOauthVariableConfig;
      // Already written, and a refresh may have replaced the tokens since: writing this sign-in's again would put back
      // a refresh token the provider has already rotated away.
      if (previous?.authorizationId === record.id) {
        return {
          variableId: locked.id,
          key: locked.key,
          method: previous.authorizationMethod ?? AgentVaultOauthVariableConnectMethod.SignIn,
          issuer: previous.issuer,
          scopes: previous.grantedScopes
        };
      }
      if (oauthVariableSettingsFingerprintOf(settings, disconnects) !== record.variableSettingsFingerprint) {
        throw new ConflictError({ message: AGENT_VAULT_OAUTH_VARIABLE_CHANGED_MESSAGE });
      }
      const { config, encryptedCredential } = buildCredentialFromAuthorization(record, {
        previousRequiredScopes: previous?.issuer === record.issuer ? previous.requiredScopes : []
      });
      const method = previous
        ? AgentVaultOauthVariableConnectMethod.Reconnect
        : AgentVaultOauthVariableConnectMethod.SignIn;
      const connection: TAgentVaultOauthVariableConnection = {
        ...config,
        serverUrl: settings.serverUrl,
        authorizationId: record.id,
        authorizationMethod: method
      };
      await agentVaultVariableDAL.updateById(
        locked.id,
        {
          encryptedValue: encryptedCredential,
          oauthConfig: { settings, connection, ...(disconnects ? { disconnects } : {}) }
        },
        tx
      );
      return {
        variableId: locked.id,
        key: locked.key,
        method,
        issuer: connection.issuer,
        scopes: connection.grantedScopes
      };
    });
  };

  // The settings are unchanged since the sign-in started, so the saved secret belongs to the same client, and its tokens
  // don't depend on which of the client's secrets exchanged the code.
  const withSavedClientSecret = (
    cipher: TProjectCipher,
    record: TAgentVaultOauthAuthorization,
    saved: Buffer | null | undefined
  ): TAgentVaultOauthAuthorization => {
    const savedSecret = saved ? openWith<{ clientSecret?: string }>(cipher, saved).clientSecret : undefined;
    if (!savedSecret) return record;
    const secret = openWith<TAgentVaultOauthSecret>(cipher, Buffer.from(record.sealedCredential!, "base64"));
    if (secret.clientSecret === savedSecret) return record;
    return {
      ...record,
      sealedCredential: sealWith(cipher, { ...secret, clientSecret: savedSecret }).toString("base64")
    };
  };

  /**
   * Writes an authorized sign-in started for a saved service into it. The caller must still be allowed to edit
   * services, and the service must still sign in itself with the provider, client and server the sign-in started with
   * (checked on the locked row), or the tokens could belong to one an edit has since replaced. Nothing here calls the
   * provider.
   */
  const writeServiceSignIn = async (
    record: TAgentVaultOauthAuthorization,
    ctx: TCompleteAuthorizationDTO["ctx"]
  ): Promise<TOauthServiceConnected> => {
    const serviceId = record.serviceId!;
    const { permission } = await accessBundlePermissionService.getAccessBundlePermission({
      actor: ctx,
      projectId: record.projectId
    });
    if (
      permission.cannot({
        action: ProjectPermissionAgentVaultAccessBundleActions.Edit,
        subject: ProjectPermissionSub.AgentVaultAccessBundles
      })
    ) {
      throw new ForbiddenRequestError({
        message: "You can no longer edit services in this project, so this sign-in wasn't saved."
      });
    }
    // Fetched before the row lock, so the lock never waits on the KMS.
    const cipher =
      record.registration === AgentVaultOauthRegistration.Manual && !record.serviceClientSecretSent
        ? await getProjectCipher(record.projectId)
        : null;

    return agentVaultServiceDAL.transaction(async (tx) => {
      const locked = await agentVaultServiceDAL.lockByIdInProject({ id: serviceId, projectId: record.projectId }, tx);
      if (!locked) {
        throw new NotFoundError({
          message: `Service with ID '${serviceId}' not found. It may have been deleted after this sign-in started.`
        });
      }
      if (!isOwnServiceOauth(locked)) {
        throw new ConflictError({
          message:
            "The service's credential changed after this sign-in started, and it no longer signs in to OAuth itself, so the tokens weren't saved."
        });
      }
      const notConnected = isServiceOauthNotConnected(locked);
      const stored = locked.credentialConfig as
        | TAgentVaultOauthServiceConfig
        | TAgentVaultOauthServiceNotConnectedConfig;
      const previous = notConnected ? null : (stored as TAgentVaultOauthServiceConfig);
      // Already written, and a refresh may have replaced the tokens since: writing this sign-in's again would put back
      // a refresh token the provider has already rotated away.
      if (previous?.authorizationId === record.id) {
        return {
          serviceId: locked.id,
          name: locked.name,
          method:
            previous.authorizationMethod === AgentVaultOauthVariableConnectMethod.Reconnect
              ? AgentVaultOauthVariableConnectMethod.Reconnect
              : AgentVaultOauthVariableConnectMethod.SignIn,
          issuer: previous.issuer,
          scopes: previous.grantedScopes
        };
      }
      if (previous && (previous.authorizedAt ?? null) !== (record.serviceAuthorizedAt ?? null)) {
        throw new ConflictError({ message: AGENT_VAULT_OAUTH_SERVICE_RECONNECTED_MESSAGE });
      }
      const settings = serviceOauthSettingsOf(stored);
      if (oauthServiceSignInFingerprintOf(settings, locked) !== record.serviceSettingsFingerprint) {
        throw new ConflictError({ message: AGENT_VAULT_OAUTH_SERVICE_CHANGED_MESSAGE });
      }
      // A sign-in at another issuer than the connection's went without the saved secret, so it stays without it: kept,
      // it would be sent to that issuer at the next reconnect.
      const { config, encryptedCredential } = buildCredentialFromAuthorization(
        cipher && (!previous || previous.issuer === record.issuer)
          ? withSavedClientSecret(cipher, record, locked.encryptedCredential)
          : record,
        { previousRequiredScopes: previous?.issuer === record.issuer ? previous.requiredScopes : [] }
      );
      const method = previous
        ? AgentVaultOauthVariableConnectMethod.Reconnect
        : AgentVaultOauthVariableConnectMethod.SignIn;
      const credentialConfig: TAgentVaultOauthServiceConfig = {
        ...config,
        settings,
        authorizationId: record.id,
        authorizationMethod: method
      };
      await agentVaultServiceDAL.updateById(locked.id, { credentialConfig, encryptedCredential }, tx);
      return {
        serviceId: locked.id,
        name: locked.name,
        method,
        issuer: credentialConfig.issuer,
        scopes: credentialConfig.grantedScopes
      };
    });
  };

  type TSignInWritten = { variableConnected?: TOauthVariableConnected; serviceConnected?: TOauthServiceConnected };

  const writeSignIn = async (
    record: TAgentVaultOauthAuthorization,
    ctx: TCompleteAuthorizationDTO["ctx"]
  ): Promise<TSignInWritten> =>
    record.variableId
      ? { variableConnected: await writeVariableSignIn(record, ctx) }
      : { serviceConnected: await writeServiceSignIn(record, ctx) };

  // What a variable or service write refuses with is worded for the user, so a dashboard sign-in shows it as its
  // failure.
  const isVariableWriteRefusal = (error: unknown) =>
    error instanceof NotFoundError ||
    error instanceof ConflictError ||
    error instanceof ForbiddenRequestError ||
    error instanceof PermissionDeniedError;

  const errorStatusOf = (error: unknown): TAgentVaultOauthAuthorizationErrorStatus => {
    if (error instanceof ConflictError) return "conflict";
    if (error instanceof ForbiddenRequestError || error instanceof PermissionDeniedError) return "forbidden";
    if (error instanceof NotFoundError) return "not-found";
    return "bad-request";
  };

  // The error a failed variable sign-in answered with the first time, so a repeat keeps its status.
  const failedCompletionError = (record: TAgentVaultOauthAuthorization) => {
    const message = record.error ?? "This sign-in failed. Start a new sign-in.";
    switch (record.errorStatus) {
      case "conflict":
        return new ConflictError({ message });
      case "forbidden":
        return new ForbiddenRequestError({ message });
      case "not-found":
        return new NotFoundError({ message });
      default:
        return new BadRequestError({ message });
    }
  };

  // The tokens now live on the variable, so the record keeps only its outcome, for a repeated completion to read.
  const settleVariableRecord = (record: TAgentVaultOauthAuthorization) => {
    Object.assign(record, { sealedCredential: null, sealedPending: "" });
  };

  // Right after the code is redeemed and before the variable is written, so a retry after any later failure, the
  // record's own final save included, finds the tokens on the record and never redeems the code again. Never throws:
  // the completion carries on, and its own error is the one to report.
  const keepUnwrittenVariableSignIn = async (record: TAgentVaultOauthAuthorization) => {
    try {
      await saveAuthorization(record);
    } catch (error) {
      logger.error(
        error,
        `agentVaultOauth: couldn't keep an unwritten variable sign-in [authorizationId=${record.id}] [projectId=${record.projectId}]`
      );
    }
  };

  const completeAuthorization = async ({
    projectId,
    ctx,
    authorizationId,
    state,
    code,
    iss,
    error,
    errorDescription
  }: TCompleteAuthorizationDTO): Promise<{ authorization: TAgentVaultOauthAuthorizationView } & TSignInWritten> => {
    const initial = await loadOwnAuthorization(authorizationId, ctx, projectId);
    if (!isSameState(initial.state, state)) {
      throw new BadRequestError({
        message:
          "The authorization response doesn't belong to this authorization. Close the window and authorize again."
      });
    }
    const isCompletable = (record: TAgentVaultOauthAuthorization) =>
      record.status === AgentVaultOauthAuthorizationStatus.Pending || isUnwrittenVariableSignIn(record);
    if (!isCompletable(initial)) return { authorization: toView(initial) };

    const lockKey = KeyStorePrefixes.AgentVaultOauthAuthorizationCompleteLock(authorizationId);
    if (!(await keyStore.setItemWithExpiryNX(lockKey, COMPLETE_LOCK_TTL_SECONDS, "1"))) {
      throw new ConflictError({
        message: "This authorization is already being completed. Wait a moment and check its status."
      });
    }

    try {
      // Re-read under the lock: a completion that finished between the first read and the lock already redeemed
      // the code, and running again would overwrite its result with the provider's invalid_grant.
      const record = await loadOwnAuthorization(authorizationId, ctx, projectId);
      if (!isCompletable(record)) return { authorization: toView(record) };

      let written: TSignInWritten = {};
      if (record.status === AgentVaultOauthAuthorizationStatus.Pending) {
        const exchanged = await exchangeCallback(record, { state, code, iss, error, errorDescription });
        if (!exchanged.ok) {
          failRecord(record, exchanged.message);
        } else {
          await applyExchange(record, exchanged);
          if (isWrittenOnCompletion(record)) await keepUnwrittenVariableSignIn(record);
        }
      }
      // A variable's sign-in, or one started for a saved service, goes straight into it. This route answers 200 either
      // way, so a refusal is the authorization's failure, which the callback page shows.
      if (isWrittenOnCompletion(record) && record.status === AgentVaultOauthAuthorizationStatus.Authorized) {
        try {
          written = await writeSignIn(record, ctx);
          settleVariableRecord(record);
        } catch (err) {
          if (!isVariableWriteRefusal(err)) throw err;
          failRecord(record, (err as Error).message, errorStatusOf(err));
        }
      }

      await saveAuthorization(record);
      return { authorization: toView(record), ...written };
    } finally {
      await keyStore.deleteItem(lockKey);
    }
  };

  /**
   * For an API caller whose callback forwards the provider's redirect, on the routes of the variable or service the
   * sign-in is for. Unlike the dashboard's route, a refusal is an error status, and the state names the authorization.
   * `null` when the sign-in was already written by an earlier completion.
   */
  const completeSignInFor = async (
    {
      projectId,
      ctx,
      state,
      code,
      iss,
      error,
      errorDescription
    }: Pick<TCompleteAuthorizationDTO, "projectId" | "ctx" | "state" | "code" | "iss" | "error" | "errorDescription">,
    { assertFor, noun }: { assertFor: (record: TAgentVaultOauthAuthorization) => void; noun: "variable" | "service" }
  ): Promise<TSignInWritten | null> => {
    const [authorizationId] = state.split(".");
    const loadFor = async () => {
      const stored = await loadAuthorization(authorizationId);
      if (!stored || !isOwnRecord(stored.record, ctx, projectId)) {
        throw new NotFoundError({ message: VARIABLE_SIGN_IN_NOT_FOUND_MESSAGE });
      }
      const { record } = stored;
      assertFor(record);
      if (!isSameState(record.state, state)) {
        throw new BadRequestError({
          message: "The sign-in response doesn't belong to this sign-in. Start a new sign-in."
        });
      }
      return record;
    };
    // An authorized record was written already, so completing it again changes nothing.
    const settled = (record: TAgentVaultOauthAuthorization) => {
      if (isUnwrittenVariableSignIn(record)) return false;
      if (record.status === AgentVaultOauthAuthorizationStatus.Authorized) return true;
      if (record.status === AgentVaultOauthAuthorizationStatus.Failed) throw failedCompletionError(record);
      return false;
    };

    if (settled(await loadFor())) return null;

    const lockKey = KeyStorePrefixes.AgentVaultOauthAuthorizationCompleteLock(authorizationId);
    if (!(await keyStore.setItemWithExpiryNX(lockKey, COMPLETE_LOCK_TTL_SECONDS, "1"))) {
      throw new ConflictError({
        message: `This sign-in is already being completed. Wait a moment, then check the ${noun}'s status.`
      });
    }

    try {
      const record = await loadFor();
      if (settled(record)) return null;

      if (!isUnwrittenVariableSignIn(record)) {
        const exchanged = await exchangeCallback(record, { state, code, iss, error, errorDescription });
        if (!exchanged.ok) {
          failRecord(record, exchanged.message);
          await saveAuthorization(record);
          throw new BadRequestError({ message: record.error ?? exchanged.message });
        }
        await applyExchange(record, exchanged);
        await keepUnwrittenVariableSignIn(record);
      }
      let written: TSignInWritten;
      try {
        written = await writeSignIn(record, ctx);
      } catch (err) {
        if (isVariableWriteRefusal(err)) {
          failRecord(record, (err as Error).message, errorStatusOf(err));
          await saveAuthorization(record);
        }
        throw err;
      }
      settleVariableRecord(record);
      await saveAuthorization(record);
      return written;
    } finally {
      await keyStore.deleteItem(lockKey);
    }
  };

  const completeVariableAuthorization = async ({
    variableId,
    ...dto
  }: TCompleteVariableAuthorizationDTO): Promise<{ variableConnected: TOauthVariableConnected | null }> => {
    const written = await completeSignInFor(dto, {
      noun: "variable",
      assertFor: (record) => {
        if (record.variableId?.toLowerCase() !== variableId.toLowerCase()) {
          throw new BadRequestError({
            message: record.variableId
              ? "This sign-in was started for a different variable. Send it to the variable it was started for."
              : "This sign-in was started for a service, not a variable. Start a new sign-in for the variable."
          });
        }
      }
    });
    return { variableConnected: written?.variableConnected ?? null };
  };

  const completeServiceAuthorization = async ({
    serviceId,
    ...dto
  }: TCompleteServiceAuthorizationDTO): Promise<{ serviceConnected: TOauthServiceConnected | null }> => {
    const written = await completeSignInFor(dto, {
      noun: "service",
      assertFor: (record) => {
        if (!record.serviceWrite || record.serviceId?.toLowerCase() !== serviceId.toLowerCase()) {
          throw new BadRequestError({
            message: record.serviceWrite
              ? "This sign-in was started for a different service. Send it to the service it was started for."
              : "This sign-in wasn't started for this service. Start one with the service's own sign-in route."
          });
        }
      }
    });
    return { serviceConnected: written?.serviceConnected ?? null };
  };

  // A variable's sign-in records the variable's settings, so tokens for settings an edit has since changed are never
  // written into it.
  const prepareVariableSignIn = async ({
    disconnects,
    ...dto
  }: Omit<Parameters<typeof prepareSignIn>[0], "subject" | "connection" | "callbackOverride"> & {
    connection: TAgentVaultOauthVariableConnection | null;
    disconnects?: number;
  }): Promise<TVariableSignInStart> => {
    const start = await prepareSignIn({ ...dto, subject: VARIABLE_SIGN_IN });
    if (!start.prepared) return start;
    return {
      ...start,
      prepared: {
        ...start.prepared,
        record: {
          ...start.prepared.record,
          variableSettingsFingerprint: oauthVariableSettingsFingerprintOf(dto.settings, disconnects)
        }
      }
    };
  };

  const saveVariableSignIn = async ({ record, authorizeUrl }: TPreparedVariableSignIn, variableId: string) => {
    await saveAuthorization({ ...record, variableId });
    return {
      id: record.id,
      authorizeUrl,
      expiresAt: new Date(Date.now() + AGENT_VAULT_OAUTH_AUTHORIZATION_TTL_SECONDS * 1000).toISOString()
    };
  };

  // Needs edit on global variables, and a refusal reads like a variable that isn't there, as in the variable service.
  // Read too, since completing the sign-in returns the variable; checked before the lookup, so it reveals nothing.
  const startVariableAuthorization = async ({
    projectId,
    ctx,
    variableId,
    clientSecret
  }: TStartVariableAuthorizationDTO) => {
    const { permission } = await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
    const canEditVariables = permission.can({
      action: ProjectPermissionAgentVaultVariableActions.Edit,
      subject: ProjectPermissionSub.AgentVaultVariables
    });
    if (
      canEditVariables &&
      permission.cannot({
        action: ProjectPermissionAgentVaultVariableActions.Read,
        subject: ProjectPermissionSub.AgentVaultVariables
      })
    ) {
      throw new ForbiddenRequestError({
        message:
          "Signing in a variable needs permission to read variables as well as edit them, since the sign-in returns the variable. Ask a project admin for read access to variables."
      });
    }
    const variable = await agentVaultVariableDAL.findByIdInProject({ id: variableId, projectId });
    if (!variable || variable.userId || variable.identityId || !canEditVariables) {
      throw new NotFoundError({ message: `Variable with ID '${variableId}' not found` });
    }
    if (variable.type !== AgentVaultVariableType.OAuth) {
      throw new BadRequestError({
        message: `The variable '${variable.key}' is a text variable. Only an OAuth variable can be signed in to.`
      });
    }
    const { settings, connection, disconnects } = variable.oauthConfig as TAgentVaultOauthVariableConfig;
    const { prepared, ...start } = await prepareVariableSignIn({
      projectId,
      ctx,
      settings,
      connection,
      encryptedValue: variable.encryptedValue ?? null,
      disconnects,
      clientSecret
    });
    return { ...start, authorization: prepared ? await saveVariableSignIn(prepared, variable.id) : null };
  };

  const assertCanEditServices = async (ctx: TStartServiceAuthorizationDTO["ctx"], projectId: string) => {
    const { permission } = await accessBundlePermissionService.getAccessBundlePermission({ actor: ctx, projectId });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.Edit,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });
  };

  // What a service's own sign-in can reuse from what it stores: the tokens' issuer and the scopes a service reported
  // missing, and the client secret, sealed with the tokens or alone before any sign-in. The secret only while the
  // client and the token endpoint it is sent to are the ones it was saved for.
  const storedServiceSignIn = (
    service: Pick<
      TAgentVaultServices,
      "type" | "config" | "credentialType" | "credentialConfig" | "memberProvidedFields" | "encryptedCredential"
    >,
    settings: TAgentVaultOauthServiceSettings,
    target: TOauthService
  ) => {
    if (!isOwnServiceOauth(service)) return { connection: null, encryptedValue: null };
    const stored = service.credentialConfig as
      | TAgentVaultOauthServiceConfig
      | TAgentVaultOauthServiceNotConnectedConfig;
    const clientChanged = isServiceOauthClientChanged(
      { settings: serviceOauthSettingsOf(stored), service },
      { settings, service: target }
    );
    return {
      connection: isServiceOauthNotConnected(service) ? null : (stored as TAgentVaultOauthServiceConfig),
      encryptedValue: clientChanged ? null : (service.encryptedCredential ?? null)
    };
  };

  /**
   * The dashboard's sign-in for a service's own OAuth, started from the settings in its form, before or after the
   * service is saved. A save then claims it with `authorizationId` and keeps the settings it was started with. It always
   * finishes on Infisical's callback page, whatever redirect URI the settings name for API sign-ins.
   */
  const createServiceSettingsAuthorization = async ({
    projectId,
    ctx,
    serverUrl,
    serviceId,
    clientSecret,
    serviceType,
    settings
  }: Omit<TCreateAuthorizationDTO, "serviceType" | "settings"> & {
    serviceType: AgentVaultServiceType;
    settings: TAgentVaultOauthServiceSettings;
  }) => {
    await assertCanEditServices(ctx, projectId);
    if (ctx.principal.type !== ActorType.USER) {
      throw new BadRequestError({
        message: "Only a user can authorize an OAuth connection, since it needs a browser."
      });
    }
    if (serviceType !== AgentVaultServiceType.Http && serviceType !== AgentVaultServiceType.Mcp) {
      throw new BadRequestError({ message: "Only HTTP and MCP services sign in to OAuth." });
    }
    if (serviceType === AgentVaultServiceType.Mcp && !serverUrl) {
      throw new BadRequestError({ message: "Send the MCP service's 'serverUrl'.", details: { field: "serverUrl" } });
    }
    if (serviceType === AgentVaultServiceType.Http && serverUrl) {
      throw new BadRequestError({
        message:
          "An HTTP service has no server URL. Send the URL to discover its OAuth provider from as 'settings.serverUrl'.",
        details: { field: "serverUrl" }
      });
    }
    const target = { type: serviceType, config: serverUrl ? { serverUrl } : {} };
    const problem = describeServiceOauthSettingsProblem(settings, target);
    if (problem) {
      throw new BadRequestError({ message: problem.message, details: { field: `settings.${problem.field}` } });
    }

    let stored: ReturnType<typeof storedServiceSignIn> = { connection: null, encryptedValue: null };
    if (serviceId) {
      const service = await agentVaultServiceDAL.findByIdInProject({ id: serviceId, projectId });
      if (!service) throw new NotFoundError({ message: `Service with ID '${serviceId}' not found` });
      if (service.type !== serviceType) {
        throw new BadRequestError({
          message: `The service '${service.name}' is a ${service.type.toUpperCase()} service, not ${serviceType.toUpperCase()}. Reload it and authorize again.`
        });
      }
      stored = storedServiceSignIn(service, settings, target);
    }

    const { prepared, ...start } = await prepareSignIn({
      projectId,
      ctx,
      settings: signInSettingsForService(settings, target),
      connection: stored.connection,
      encryptedValue: stored.encryptedValue,
      clientSecret,
      subject: SERVICE_SIGN_IN,
      callbackOverride: redirectUri()
    });
    if (!prepared) return { ...start, authorization: null };
    const record: TAgentVaultOauthAuthorization = {
      ...prepared.record,
      serviceId: serviceId ?? null,
      serviceType,
      serviceSettings: settings,
      serverUrl: serverUrl ?? prepared.record.serverUrl
    };
    await saveAuthorization(record);
    return { ...start, authorization: { id: record.id, authorizeUrl: prepared.authorizeUrl } };
  };

  /**
   * A sign-in link for a saved service's own OAuth, with the settings it was saved with, for a user of the caller's own
   * app who never sees Infisical, or for a dashboard user. It completes on the service's own route, or on Infisical's
   * callback page when the settings name no redirect URI, and is written into the service then.
   */
  const startServiceAuthorization = async ({
    projectId,
    ctx,
    serviceId,
    clientSecret
  }: TStartServiceAuthorizationDTO) => {
    await assertCanEditServices(ctx, projectId);
    const service = await agentVaultServiceDAL.findByIdInProject({ id: serviceId, projectId });
    if (!service) throw new NotFoundError({ message: `Service with ID '${serviceId}' not found` });
    if (service.credentialType !== AgentVaultCredentialType.OAuth) {
      throw new BadRequestError({
        message: `The service '${service.name}' doesn't use an OAuth credential. Set its credential to OAuth first.`
      });
    }
    if (isMemberProvidedOauth(service)) {
      throw new BadRequestError({
        message: `The service '${service.name}' leaves its OAuth sign-in to each member, so each member connects their own account instead.`
      });
    }
    if (isVariableOauth(service)) {
      throw new BadRequestError({
        message: `The service '${service.name}' uses an OAuth variable's sign-in. Sign the variable in instead, or give the service its own OAuth settings.`
      });
    }
    const settings = serviceOauthSettingsOf(
      service.credentialConfig as TAgentVaultOauthServiceConfig | TAgentVaultOauthServiceNotConnectedConfig
    );
    const stored = storedServiceSignIn(service, settings, service);
    const { prepared, ...start } = await prepareSignIn({
      projectId,
      ctx,
      settings: signInSettingsForService(settings, service),
      connection: stored.connection,
      encryptedValue: stored.encryptedValue,
      clientSecret,
      subject: SERVICE_SIGN_IN
    });
    if (!prepared) return { ...start, authorization: null };
    const record: TAgentVaultOauthAuthorization = {
      ...prepared.record,
      serviceId: service.id,
      serviceType: service.type as AgentVaultServiceType,
      serviceSettings: settings,
      serviceWrite: true,
      serviceSettingsFingerprint: oauthServiceSignInFingerprintOf(settings, service),
      serviceAuthorizedAt: stored.connection?.authorizedAt ?? null,
      serviceClientSecretSent: Boolean(clientSecret),
      serverUrl: getServiceServerUrl(service.config) ?? prepared.record.serverUrl
    };
    await saveAuthorization(record);
    return {
      ...start,
      authorization: {
        id: record.id,
        authorizeUrl: prepared.authorizeUrl,
        expiresAt: new Date(Date.now() + AGENT_VAULT_OAUTH_AUTHORIZATION_TTL_SECONDS * 1000).toISOString()
      }
    };
  };

  const getAuthorization = async ({ ctx, projectId, authorizationId }: TGetAuthorizationDTO) => ({
    authorization: toView(await loadOwnAuthorization(authorizationId, ctx, projectId))
  });

  const loadUsableAuthorization = async (
    { authorizationId, projectId, serviceId, ctx, serverUrl, personal }: TClaimAuthorizationDTO,
    action: string,
    { anyIntent = false }: { anyIntent?: boolean } = {}
  ) => {
    const stored = await loadOwnStoredAuthorization(authorizationId, ctx, projectId);
    const { record } = stored;
    // A variable's sign-in is written into the variable when it completes, and nowhere else.
    if (record.variableId) {
      throw new BadRequestError({
        message:
          "This authorization signs in an OAuth variable, so it can't be used for a service. Authorize the service again."
      });
    }
    // So is one started on a saved service's own sign-in route.
    if (record.serviceWrite) {
      throw new BadRequestError({
        message:
          "This sign-in is saved to its service when it finishes, so it can't be sent with a save. Finish it, then reload the service."
      });
    }
    // A member's sign-in only ever becomes their own personal value, and an admin's only the service's credential.
    if (!anyIntent && Boolean(record.personal) !== Boolean(personal)) {
      throw new BadRequestError({
        message: personal
          ? "This authorization was started to connect the service itself, not your own account. Connect your account again."
          : "This authorization connects your own account, so it can't set the service's credential. Authorize the service again."
      });
    }
    assertAuthorizationFitsService(record, serverUrl);
    if (record.serviceId && record.serviceId.toLowerCase() !== serviceId?.toLowerCase()) {
      throw new BadRequestError({
        message: serviceId
          ? "This authorization was started for a different service. Authorize this service again."
          : "This authorization reauthorizes an existing service, so it can't create a new one. Authorize again."
      });
    }
    if (record.status === AgentVaultOauthAuthorizationStatus.Failed) {
      throw new BadRequestError({
        message: `This authorization failed, so it can't be used. Start a new one. ${record.error ?? ""}`.trim()
      });
    }
    if (record.status !== AgentVaultOauthAuthorizationStatus.Authorized || !record.sealedCredential) {
      throw new BadRequestError({
        message: `This authorization hasn't finished yet. Finish signing in, then ${action}.`
      });
    }
    return stored;
  };

  // Single use: the save that deletes the record wins, so two saves racing for one authorization end with one
  // winner. A save that then fails (a name conflict, say) restores it, so it can be retried without authorizing
  // again. Only an authorized record is consumed, and completion never rewrites one, so the record validated
  // here is the one deleted.
  const claimAuthorization = async (dto: TClaimAuthorizationDTO) => {
    const recordKey = KeyStorePrefixes.AgentVaultOauthAuthorization(dto.authorizationId);
    const { record, raw } = await loadUsableAuthorization(dto, "save");

    const remainingTtlSeconds = await keyStore.ttl(recordKey);
    if ((await keyStore.deleteItem(recordKey)) !== 1) {
      throw new ConflictError({
        message: "This authorization was already used by another save. Authorize the service again."
      });
    }

    // Never throws: it runs while a save is failing, and that save's own error is the one to report.
    const restore = async () => {
      if (!(remainingTtlSeconds > 0)) return;
      try {
        await keyStore.setItemWithExpiry(recordKey, remainingTtlSeconds, raw);
      } catch (error) {
        logger.warn(
          error,
          `agentVaultOauth: could not restore the authorization after a failed save [authorizationId=${dto.authorizationId}]`
        );
      }
    };

    return { record, restore };
  };

  // Loading a server's tools before the service is saved. Reads the authorization without claiming it, so the save
  // that follows still can, and applies the same checks the save will except intent: nothing is stored, so an admin
  // may load the tools of a service that leaves sign-in to members with a sign-in of their own, made as a member.
  const readAuthorizationAccessToken = async (dto: Omit<TClaimAuthorizationDTO, "personal">) => {
    const { record } = await loadUsableAuthorization(dto, "load the tools", { anyIntent: true });
    const secret = await open<TAgentVaultOauthSecret>(dto.projectId, Buffer.from(record.sealedCredential!, "base64"));
    return secret.accessToken;
  };

  const serviceTokenHolder = (serviceId: string): TOauthTokenHolder => {
    let notSignedIn = false;
    return {
      lockKey: KeyStorePrefixes.AgentVaultOauthRefreshLock(serviceId),
      logLabel: `serviceId=${serviceId}`,
      deadLoginMessage: (reason) => `This service's login is no longer accepted (${reason}). Reauthorize this service.`,
      reauthorizeStep: () => "Reauthorize this service.",
      notFoundMessage: () => (notSignedIn ? "This service isn't signed in to OAuth yet. Sign it in." : undefined),
      load: async () => {
        notSignedIn = false;
        const service = await agentVaultServiceDAL.findByIdPrimary(serviceId);
        // A session's own service is written only through its DAL, by the inline holder.
        if (!service || service.sessionId || !isOwnServiceOauth(service)) return undefined;
        // Its sealed credential, if any, is only the client secret until a sign-in or import.
        if (isServiceOauthNotConnected(service)) {
          notSignedIn = true;
          return undefined;
        }
        if (!service.encryptedCredential) return undefined;
        return {
          rowId: service.id,
          config: service.credentialConfig as TAgentVaultOauthConfig,
          encryptedCredential: service.encryptedCredential,
          hostPattern: service.hostPattern ?? null,
          serverUrl: getServiceServerUrl(service.config)
        };
      },
      swap: async ({ from, secret, patch, keepAdditionalScopesStatus }) => {
        const row = await agentVaultServiceDAL.compareAndSwapCredential({
          id: from.rowId,
          expectedEncryptedCredential: from.encryptedCredential,
          encryptedCredential: secret,
          credentialConfigPatch: patch,
          keepAdditionalScopesStatus
        });
        return row
          ? {
              rowId: row.id,
              config: row.credentialConfig as TAgentVaultOauthConfig,
              hostPattern: row.hostPattern ?? null,
              serverUrl: getServiceServerUrl(row.config)
            }
          : undefined;
      },
      addRequiredScopes: ({ from, rejectedTokenHash, requiredScopes }) =>
        agentVaultServiceDAL.addRequiredScopes({
          id: from.rowId,
          expectedEncryptedCredential: from.encryptedCredential,
          rejectedTokenHash,
          requiredScopes
        })
    };
  };

  // The owner's row is re-read by service and owner on every load, since a reconnect replaces it; a swap against the
  // replaced row's id then matches nothing and the reconnect's tokens stand.
  const personalTokenHolder = (serviceId: string, owner: TAgentVaultOwner): TOauthTokenHolder => {
    const ownerId = (owner.userId ?? owner.identityId)!;
    return {
      lockKey: KeyStorePrefixes.AgentVaultOauthPersonalRefreshLock(serviceId, ownerId),
      logLabel: `serviceId=${serviceId}] [ownerId=${ownerId}`,
      // Reconnecting signs in with the admin's app again, so a refused app is only fixed by an admin. A dynamic client is
      // registered afresh on reconnect.
      deadLoginMessage: (reason, { clientRefused, config }) =>
        clientRefused && config.registration === AgentVaultOauthRegistration.Manual
          ? `The provider refused the OAuth app this service signs in with (${reason}). Reconnecting won't fix this. Ask a project admin to update the OAuth app on the service.`
          : `Your login to this service is no longer accepted (${reason}). Connect your account again.`,
      reauthorizeStep: () => "Connect your account again.",
      load: async () => {
        const row = await agentVaultPersonalValueDAL.findOauthForOwner({ serviceId, owner });
        if (!row) return undefined;
        return {
          rowId: row.id,
          config: row.oauthConfig as TAgentVaultOauthConfig,
          encryptedCredential: row.encryptedValue,
          hostPattern: row.hostPattern ?? null,
          serverUrl: getServiceServerUrl(row.config)
        };
      },
      swap: async ({ from, secret, patch, keepAdditionalScopesStatus }) => {
        const row = await agentVaultPersonalValueDAL.compareAndSwapOauth({
          id: from.rowId,
          expectedEncryptedValue: from.encryptedCredential,
          encryptedValue: secret,
          oauthConfigPatch: patch,
          keepAdditionalScopesStatus
        });
        // Changing where the service points deletes every member's row, so a row still there points where it did.
        return row
          ? {
              rowId: from.rowId,
              config: row.oauthConfig as TAgentVaultOauthConfig,
              hostPattern: from.hostPattern,
              serverUrl: from.serverUrl
            }
          : undefined;
      },
      addRequiredScopes: ({ from, rejectedTokenHash, requiredScopes }) =>
        agentVaultPersonalValueDAL.addRequiredScopes({
          id: from.rowId,
          expectedEncryptedValue: from.encryptedCredential,
          rejectedTokenHash,
          requiredScopes
        })
    };
  };

  /**
   * For a service whose credential is an OAuth variable: the tokens are the variable's, and a refresh writes them back
   * there (into `oauthConfig.connection`, compare-and-swap on `encryptedValue`), so every service using the variable
   * gets them. Where they may go is the service's: its host and server URL, and only while it still uses this
   * variable. Both rows are read on the primary on every load. One lock per variable, so services sharing it refresh
   * once. With `{ projectId }` instead of a service, nothing pins where the tokens go: the caller sends them only to a
   * URL an admin typed.
   */
  const variableTokenHolder = (
    variableId: string,
    target: { serviceId: string } | { projectId: string }
  ): TOauthTokenHolder => {
    const serviceId = "serviceId" in target ? target.serviceId : null;
    let key = "this variable";
    let notSignedIn = false;
    // A service that is gone or in another project points nowhere this token may go, which is a move: resolve's
    // refresh then tries the next service using the variable.
    const loadDestination = async (projectId: string) => {
      if (!serviceId) return { hostPattern: null, serverUrl: null };
      const service = await agentVaultServiceDAL.findByIdPrimary(serviceId);
      if (!service || service.projectId !== projectId) {
        throw new ConflictError({ message: AGENT_VAULT_SERVICE_MOVED_MESSAGE });
      }
      if (oauthVariableIdOf(service) !== variableId) {
        throw new ConflictError({ message: AGENT_VAULT_SERVICE_VARIABLE_CHANGED_MESSAGE });
      }
      return { hostPattern: service.hostPattern ?? null, serverUrl: getServiceServerUrl(service.config) };
    };
    return {
      lockKey: KeyStorePrefixes.AgentVaultOauthVariableRefreshLock(variableId),
      logLabel: serviceId ? `variableId=${variableId}] [serviceId=${serviceId}` : `variableId=${variableId}`,
      server: "server",
      // Neutral about where to sign in: a variable can be signed in from the dashboard or through the API. A refused
      // app of the caller's own isn't fixed by signing in again with the stored secret, only with the app's new one.
      deadLoginMessage: (reason, { clientRefused, config }) =>
        clientRefused && config.registration === AgentVaultOauthRegistration.Manual
          ? `The provider refused ${key}'s OAuth app (${reason}). Enter the app's new Client Secret, then sign it in again.`
          : `${key}'s sign-in is no longer accepted (${reason}). Sign it in again.`,
      reauthorizeStep: () => `Sign ${key} in again.`,
      notFoundMessage: () => (notSignedIn ? `${key} isn't signed in. Sign it in.` : undefined),
      load: async () => {
        notSignedIn = false;
        const variable = await agentVaultVariableDAL.findOauthByIdPrimary(variableId);
        if (!variable || ("projectId" in target && variable.projectId !== target.projectId)) return undefined;
        key = variable.key;
        const destination = await loadDestination(variable.projectId);
        const { connection } = variable.oauthConfig as TAgentVaultOauthVariableConfig;
        if (!variable.encryptedValue || !connection) {
          notSignedIn = true;
          return undefined;
        }
        return {
          rowId: variable.id,
          config: connection as TAgentVaultOauthConfig,
          encryptedCredential: variable.encryptedValue,
          ...destination
        };
      },
      swap: async ({ from, secret, patch, keepAdditionalScopesStatus }) => {
        const row = await agentVaultVariableDAL.compareAndSwapOauthConnection({
          id: from.rowId,
          expectedEncryptedValue: from.encryptedCredential,
          encryptedValue: secret,
          connectionPatch: patch,
          keepAdditionalScopesStatus
        });
        if (!row) return undefined;
        const { connection } = row.oauthConfig as TAgentVaultOauthVariableConfig;
        const written = { rowId: row.id, config: connection as TAgentVaultOauthConfig };
        if (!serviceId) return { ...written, hostPattern: null, serverUrl: null };
        // Re-read, since the service may have moved, or switched to another variable, while the provider answered.
        // The write stands either way: it is the variable's own state.
        const service = await agentVaultServiceDAL.findByIdPrimary(serviceId);
        if (service && oauthVariableIdOf(service) !== variableId) {
          throw new ConflictError({ message: AGENT_VAULT_SERVICE_VARIABLE_CHANGED_MESSAGE });
        }
        return {
          ...written,
          hostPattern: service?.hostPattern ?? null,
          serverUrl: service ? getServiceServerUrl(service.config) : null
        };
      },
      addRequiredScopes: ({ from, rejectedTokenHash, requiredScopes }) =>
        agentVaultVariableDAL.addOauthRequiredScopesToConnection({
          id: from.rowId,
          expectedEncryptedValue: from.encryptedCredential,
          rejectedTokenHash,
          requiredScopes
        })
    };
  };

  // Tokens sent with a session, on the row of the session's own service. They go once the session ends, and every load
  // and write refuses a row whose secrets were deleted.
  const inlineTokenHolder = (serviceId: string): TOauthTokenHolder => ({
    lockKey: KeyStorePrefixes.AgentVaultOauthRefreshLock(serviceId),
    logLabel: `inlineServiceId=${serviceId}`,
    server: "server",
    deadLoginMessage: (reason) =>
      `The OAuth tokens sent with this session are no longer accepted (${reason}). Start a new session with new tokens.`,
    reauthorizeStep: () => "Start a new session with new tokens.",
    load: async () => {
      const row = await agentVaultSessionInlineServiceDAL.findOauthTokensByIdPrimary(serviceId);
      if (!row?.encryptedCredential || isVariableOauth(row)) return undefined;
      return {
        rowId: row.id,
        config: row.credentialConfig as TAgentVaultOauthConfig,
        encryptedCredential: row.encryptedCredential,
        hostPattern: row.hostPattern ?? null,
        serverUrl: getServiceServerUrl(row.config)
      };
    },
    swap: async ({ from, secret, patch, keepAdditionalScopesStatus }) => {
      const row = await agentVaultSessionInlineServiceDAL.compareAndSwapOauthTokens({
        id: from.rowId,
        expectedEncryptedCredential: from.encryptedCredential,
        encryptedCredential: secret,
        credentialConfigPatch: patch,
        keepAdditionalScopesStatus
      });
      return row
        ? {
            rowId: row.id,
            config: row.credentialConfig as TAgentVaultOauthConfig,
            hostPattern: row.hostPattern ?? null,
            serverUrl: getServiceServerUrl(row.config)
          }
        : undefined;
    },
    addRequiredScopes: ({ from, rejectedTokenHash, requiredScopes }) =>
      agentVaultSessionInlineServiceDAL.addOauthRequiredScopes({
        id: from.rowId,
        expectedEncryptedCredential: from.encryptedCredential,
        rejectedTokenHash,
        requiredScopes
      })
  });

  const tokenHolderOf = (serviceId: string, owner?: TAgentVaultOwner, variableId?: string, inline?: boolean) => {
    if (variableId) return variableTokenHolder(variableId, { serviceId });
    if (inline) return inlineTokenHolder(serviceId);
    return owner ? personalTokenHolder(serviceId, owner) : serviceTokenHolder(serviceId);
  };

  const tokensNotFound = (
    holder: TOauthTokenHolder,
    serviceId: string,
    owner?: TAgentVaultOwner,
    variableId?: string,
    inline?: boolean
  ) => {
    if (inline) {
      return new NotFoundError({
        message: `The session's service with ID '${serviceId}' has no OAuth tokens: the session ended, or they were never sent.`
      });
    }
    if (variableId) {
      return new NotFoundError({
        message:
          holder.notFoundMessage?.() ??
          `The OAuth variable used by the service with ID '${serviceId}' isn't signed in, or the service no longer exists.`
      });
    }
    return new NotFoundError({
      message: owner
        ? `No connected account was found for the service with ID '${serviceId}'. Connect your account again.`
        : (holder.notFoundMessage?.() ?? `OAuth service with ID '${serviceId}' not found`)
    });
  };

  // An unchanged blob holds the same tokens, so a re-read only opens the blob when it changed.
  const loadOauthTokens = async (
    holder: TOauthTokenHolder,
    notFound: () => Error,
    cipher: () => Promise<TProjectCipher>,
    previous?: TLoadedOauthService
  ): Promise<TLoadedOauthService> => {
    const loaded = await holder.load();
    if (!loaded) throw notFound();
    const secret = previous?.encryptedCredential.equals(loaded.encryptedCredential)
      ? previous.secret
      : openWith<TAgentVaultOauthSecret>(await cipher(), loaded.encryptedCredential);
    return { ...loaded, secret };
  };

  const writeStatus = async (
    holder: TOauthTokenHolder,
    from: TOauthTokenSnapshot,
    { lastError, ...rest }: Partial<TAgentVaultOauthConfig>,
    previousStatus: AgentVaultOauthStatus
  ) => {
    // Whatever reached the message, jsonb has to be able to store it.
    const patch = {
      ...rest,
      ...(lastError === undefined ? {} : { lastError: normalizeProviderText(lastError) || null })
    };
    const updated = await holder.swap({ from, patch });
    if (updated && patch.status && patch.status !== previousStatus) {
      logger.warn(
        `agentVaultOauth: status changed [${holder.logLabel}] [from=${previousStatus}] [to=${patch.status}] [reason=${patch.lastError ?? "none"}]`
      );
    }
    return updated;
  };

  // One algorithm for resolve's lazy refresh and the proxy's on-demand refresh, for a service's own tokens, a member's,
  // or an OAuth variable's. A failing provider never throws from here: the caller gets the current token and the
  // failure is recorded where the tokens live. Without a destination nothing pins where the token goes.
  const refreshHeldToken = async ({
    holder,
    notFound,
    projectId,
    rejectedTokenHash,
    expiresWithinSeconds,
    destination,
    rejectionUnvouched = false
  }: {
    holder: TOauthTokenHolder;
    notFound: () => Error;
    projectId: string;
    rejectedTokenHash?: string;
    expiresWithinSeconds?: number;
    destination?: TRefreshServiceTokenDTO["destination"];
    // The rejection came from a server no service vouches for, so on its own it never marks the login dead.
    rejectionUnvouched?: boolean;
  }): Promise<{ credential: TResolvedOauthCredential; status: AgentVaultOauthStatus }> => {
    const deadline = Date.now() + REFRESH_ANSWER_DEADLINE_MS;
    let cipherPair: Promise<TProjectCipher> | null = null;
    const cipher = () => {
      cipherPair ??= getProjectCipher(projectId);
      return cipherPair;
    };

    // Checked on every row a token can come from, so a move that lands mid-refresh can't send the new server's
    // token to the old host, nor refresh a token the caller would then misdirect.
    const assertSameDestination = (loaded: TLoadedOauthService) => {
      if (!destination) return loaded;
      if (
        loaded.hostPattern !== destination.hostPattern ||
        (destination.serverUrl !== undefined && loaded.serverUrl !== destination.serverUrl)
      ) {
        throw new ConflictError({ message: AGENT_VAULT_SERVICE_MOVED_MESSAGE });
      }
      return loaded;
    };
    const load = async (previous?: TLoadedOauthService) =>
      assertSameDestination(await loadOauthTokens(holder, notFound, cipher, previous));

    let current = await load();
    const answer = () => {
      assertSameDestination(current);
      return {
        credential: toResolvedOauthCredential(current.config, current.secret.accessToken),
        status: current.config.status
      };
    };

    const fromWrittenRow = (
      row: NonNullable<Awaited<ReturnType<TOauthTokenHolder["swap"]>>>,
      secret: TAgentVaultOauthSecret,
      encryptedCredential: Buffer
    ): TLoadedOauthService => assertSameDestination({ ...row, secret, encryptedCredential });

    // A failed swap means the row moved on (a reauthorization, usually), and the new row is the answer.
    const applyStatus = async (patch: Partial<TAgentVaultOauthConfig>) => {
      const updated = await writeStatus(holder, current, patch, current.config.status);
      current = updated ? fromWrittenRow(updated, current.secret, current.encryptedCredential) : await load(current);
    };

    const decide = (): ReturnType<typeof decideRefresh> => {
      const decision = decideRefresh({
        status: current.config.status,
        expiresAt: current.config.expiresAt,
        accessTokenHash: current.config.accessTokenHash,
        hasRefreshToken: Boolean(current.secret.refreshToken),
        rejectedTokenHash,
        expiresWithinSeconds,
        now: new Date(),
        server: holder.server
      });
      if (rejectionUnvouched && rejectedTokenHash !== undefined && decision.action === "needs-reauthorization") {
        return { action: "return-current" };
      }
      return decision;
    };

    const markNeedsReauthorization = (reason: string) =>
      applyStatus({ status: AgentVaultOauthStatus.NeedsReauthorization, lastError: reason });

    const first = decide();
    if (first.action === "return-current") return answer();
    if (first.action === "needs-reauthorization") {
      await markNeedsReauthorization(`${first.reason} ${holder.reauthorizeStep()}`);
      return answer();
    }

    let lock: TKeyStoreLock;
    try {
      lock = await keyStore.acquireLock(
        [holder.lockKey],
        REFRESH_LOCK_DURATION_MS,
        rejectedTokenHash === undefined ? RESOLVE_REFRESH_LOCK_SETTINGS : REJECTED_TOKEN_REFRESH_LOCK_SETTINGS
      );
    } catch {
      // Another refresh held the lock the whole time; whatever it stored is the best answer available.
      current = await load(current);
      return answer();
    }

    try {
      current = await load(current);
      const second = decide();
      if (second.action === "return-current") return answer();
      if (second.action === "needs-reauthorization") {
        await markNeedsReauthorization(`${second.reason} ${holder.reauthorizeStep()}`);
        return answer();
      }

      const budgetMs = Math.min(TOKEN_REQUEST_BUDGET_MS, deadline - Date.now());
      if (budgetMs < MIN_REFRESH_BUDGET_MS) return answer();

      const { config, secret } = current;
      const result = await refreshAccessToken({
        http,
        issuer: config.issuer,
        tokenEndpoint: config.tokenEndpoint,
        clientId: config.clientId,
        clientSecret: secret.clientSecret,
        tokenEndpointAuthMethod: config.tokenEndpointAuthMethod,
        resource: config.resource,
        requestedScopes: config.requestedScopes,
        sensitiveValues: [secret.accessToken],
        refreshToken: secret.refreshToken!,
        budgetMs
      });

      if (!result.ok) {
        if (isDeadLoginError(result.errorCode)) {
          await markNeedsReauthorization(
            holder.deadLoginMessage(result.message, {
              clientRefused: isClientRefusedError(result.errorCode),
              config
            })
          );
        } else {
          await applyStatus({ lastError: result.message });
          logger.warn(`agentVaultOauth: token refresh failed [${holder.logLabel}] [error=${result.message}]`);
        }
        return answer();
      }

      const now = new Date();
      const nextSecret: TAgentVaultOauthSecret = {
        accessToken: result.tokens.accessToken,
        // RFC 6749 section 6: a server that issues no new refresh token keeps the old one valid.
        refreshToken: result.tokens.refreshToken ?? secret.refreshToken,
        clientSecret: secret.clientSecret
      };
      const compatibility = withTokenCompatibility(config.compatibility, {
        resourceDropped: result.resourceDropped,
        scopesCommaSeparated: result.tokens.scopesCommaSeparated
      });
      const patch: Partial<TAgentVaultOauthConfig> = {
        // Missing scopes stay missing after a refresh; only reauthorizing can add them.
        // `keepAdditionalScopesStatus` below covers a scope report that lands after this read.
        status:
          config.status === AgentVaultOauthStatus.NeedsAdditionalScopes
            ? AgentVaultOauthStatus.NeedsAdditionalScopes
            : AgentVaultOauthStatus.Connected,
        expiresAt: expiresAtFrom(result.tokens.expiresIn, now),
        accessTokenHash: hashAccessToken(result.tokens.accessToken),
        grantedScopes: result.tokens.scopes ?? config.grantedScopes,
        lastRefreshedAt: now.toISOString(),
        lastError: null,
        ...(result.resourceDropped ? { resource: null } : {}),
        ...(compatibility === config.compatibility ? {} : { compatibility })
      };
      const encryptedCredential = sealWith(await cipher(), nextSecret);
      const swapped = await holder.swap({
        from: current,
        secret: encryptedCredential,
        patch,
        keepAdditionalScopesStatus: true
      });

      if (!swapped) {
        // Someone reauthorized while this refresh was in flight, and their tokens stand.
        current = await load(current);
        return answer();
      }
      current = fromWrittenRow(swapped, nextSecret, encryptedCredential);
      return answer();
    } finally {
      await lock.release().catch(() => {});
    }
  };

  const refreshServiceToken = ({ serviceId, owner, variableId, inline, ...rest }: TRefreshServiceTokenDTO) => {
    const holder = tokenHolderOf(serviceId, owner, variableId, inline);
    return refreshHeldToken({
      holder,
      notFound: () => tokensNotFound(holder, serviceId, owner, variableId, inline),
      ...rest
    });
  };

  // For loading an unsaved service's tools, or a saved one's with a variable or server URL the save hasn't stored yet:
  // the token goes only to the URL the admin typed, so no service pins it. A wrong URL refusing the token mustn't
  // mark a variable every service shares as needing a new sign-in.
  const refreshVariableToken = ({ variableId, projectId, ...rest }: TRefreshVariableTokenDTO) => {
    const holder = variableTokenHolder(variableId, { projectId });
    return refreshHeldToken({
      holder,
      notFound: () =>
        new NotFoundError({
          message: holder.notFoundMessage?.() ?? `OAuth variable with ID '${variableId}' not found`
        }),
      projectId,
      rejectionUnvouched: true,
      ...rest
    });
  };

  // From a `403 insufficient_scope` challenge. Nothing is refreshed, since only reauthorizing can add scopes. Only
  // the refused token is known to lack them (a replacement may carry them), and a connection that needs reauthorizing
  // keeps saying so; the UPDATE checks both against the row it writes, so a report that matches neither is a no-op.
  const reportMissingScopes = async ({
    serviceId,
    owner,
    variableId,
    inline,
    rejectedTokenHash,
    requiredScopes,
    hostPattern
  }: TReportMissingScopesDTO) => {
    const holder = tokenHolderOf(serviceId, owner, variableId, inline);
    const loaded = await holder.load();
    if (!loaded) throw tokensNotFound(holder, serviceId, owner, variableId, inline);
    if (loaded.hostPattern !== hostPattern) throw new ConflictError({ message: AGENT_VAULT_SERVICE_MOVED_MESSAGE });

    const previousStatus = loaded.config.status;
    const updated = await holder.addRequiredScopes({
      from: loaded,
      rejectedTokenHash,
      requiredScopes
    });
    if (updated && previousStatus !== AgentVaultOauthStatus.NeedsAdditionalScopes) {
      logger.warn(
        `agentVaultOauth: status changed [${holder.logLabel}] [from=${previousStatus}] [to=${AgentVaultOauthStatus.NeedsAdditionalScopes}] [reason=insufficient_scope]`
      );
    }
  };

  // For a service whose sign-in each member does: the server is checked once at setup, so a URL with no OAuth fails
  // the save rather than every member's sign-in, and the client every member signs in with is settled here. Nothing
  // is kept: each member's sign-in registers its own client, as an admin's reauthorization does. A guessed /register
  // is tried once here, and the client it creates is left unused.
  // An HTTP service's members sign in with its settings, so they are checked once here, as an MCP service's server is.
  const prepareMemberOauthFromSettings = async ({
    settings,
    target,
    clientSecret
  }: {
    settings: TAgentVaultOauthServiceSettings;
    target: { type: AgentVaultServiceType; config: unknown };
    clientSecret?: string;
  }): Promise<{ config: TAgentVaultOauthMemberConfig; clientSecret?: string }> => {
    const { clientId } = settings;
    if (clientSecret && !clientId) {
      throw new BadRequestError({ message: OAUTH_CLIENT_SECRET_NEEDS_ID_MESSAGE, details: { oauthSetup: true } });
    }
    const signIn = signInSettingsForService(settings, target);
    const server = signIn.serverUrl ?? signIn.authorizationEndpoint!;
    const memberConfigOf = (issuer: string): TAgentVaultOauthMemberConfig => ({
      type: AgentVaultCredentialType.OAuth,
      serverUrl: getServiceServerUrl(target.config),
      issuer,
      registration: clientId ? AgentVaultOauthRegistration.Manual : AgentVaultOauthRegistration.Dynamic,
      clientId: clientId ?? null,
      settings
    });
    const ownAppNeeded = (problem: string) =>
      oauthSetupError(
        server,
        `${problem} Enter the client ID (and secret, if it has one) of your own OAuth app, which every member then signs in with.`,
        { registrationRequired: true }
      );

    if (isManualOauthVariable(signIn)) {
      if (!clientId) throw ownAppNeeded("a provider set up by hand gives Infisical no way to register a client.");
      return { config: memberConfigOf(oauthVariableIssuerOf(signIn)!), clientSecret };
    }
    const discovery = await discoverOauthServer(http, server, undefined, {
      allowIssuerMismatch: true,
      issuerFromServerPath: true
    });
    if (discovery.endpointsGuessed || discovery.issuerMismatch) {
      throw oauthSetupError(
        server,
        "Infisical couldn't confirm the provider's sign-in endpoints. Enter the authorization and token URLs under Advanced OAuth options."
      );
    }
    if (!clientId && !discovery.registrationEndpoint) {
      throw ownAppNeeded("the provider doesn't support automatic client registration.");
    }
    return { config: memberConfigOf(discovery.issuer), clientSecret };
  };

  const prepareMemberOauth = async (
    dto:
      | { serverUrl: string; clientId?: string | null; clientSecret?: string }
      | Parameters<typeof prepareMemberOauthFromSettings>[0]
  ): Promise<{ config: TAgentVaultOauthMemberConfig; clientSecret?: string }> => {
    if ("settings" in dto) return prepareMemberOauthFromSettings(dto);
    const { serverUrl, clientId, clientSecret } = dto;
    if (clientSecret && !clientId) {
      throw new BadRequestError({ message: OAUTH_CLIENT_SECRET_NEEDS_ID_MESSAGE, details: { oauthSetup: true } });
    }
    const discovery = await discoverOauthServer(http, serverUrl);
    if (!clientId) {
      // Both refusals carry the signal the admin's own sign-in gets as `registrationRequired`, so the sheet opens the
      // client fields.
      if (!discovery.oauthAdvertised) {
        throw oauthSetupError(
          serverUrl,
          "the server doesn't advertise OAuth, so members would have nothing to sign in to. Check the server URL, or enter the client ID of your own OAuth app if the server supports OAuth without advertising it.",
          { registrationRequired: true }
        );
      }
      const noRegistration = () =>
        oauthSetupError(
          serverUrl,
          "the server doesn't support automatic client registration. Enter the client ID (and secret, if it has one) of your own OAuth app, which every member then signs in with.",
          { registrationRequired: true }
        );
      if (!discovery.registrationEndpoint) throw noRegistration();
      // A guessed /register is only known to work once it does, so a client is registered and left unused rather than
      // every member's sign-in failing later. An advertised endpoint is trusted, as an admin's own sign-in trusts it.
      if (discovery.endpointsGuessed) {
        try {
          await registerOauthClient({
            http,
            serverUrl,
            registrationEndpoint: discovery.registrationEndpoint,
            redirectUri: redirectUri(),
            grantTypesSupported: discovery.grantTypesSupported,
            tokenEndpointAuthMethodsSupported: discovery.tokenEndpointAuthMethodsSupported
          });
        } catch (error) {
          if (error instanceof OauthRegistrationError) throw noRegistration();
          throw error;
        }
      }
    }
    return {
      config: {
        type: AgentVaultCredentialType.OAuth,
        serverUrl,
        issuer: discovery.issuer,
        registration: clientId ? AgentVaultOauthRegistration.Manual : AgentVaultOauthRegistration.Dynamic,
        clientId: clientId ?? null
      },
      clientSecret
    };
  };

  return {
    createAuthorization,
    completeAuthorization,
    prepareVariableSignIn,
    saveVariableSignIn,
    startVariableAuthorization,
    completeVariableAuthorization,
    createServiceSettingsAuthorization,
    startServiceAuthorization,
    completeServiceAuthorization,
    getAuthorization,
    claimAuthorization,
    readAuthorizationAccessToken,
    buildCredentialFromAuthorization,
    refreshServiceToken,
    refreshVariableToken,
    reportMissingScopes,
    prepareMemberOauth
  };
};
