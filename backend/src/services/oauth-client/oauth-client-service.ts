import { OrganizationActionScope, OrgMembershipStatus, TOauthClients, TOrganizations } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import {
  FOREIGN_SSO_SESSION_ERROR_NAME,
  OrgPermissionActions,
  OrgPermissionSsoActions,
  OrgPermissionSubjects,
  TActorContextService,
  TOrgPermissionService,
  TSsoSessionService
} from "@app/domains/platform/organizations/ce/module";
import { EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TOidcConfigDALFactory } from "@app/ee/services/oidc/oidc-config-dal";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType, AuthMethod, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto";
import { BadRequestError, ForbiddenRequestError, NotFoundError, UnauthorizedError } from "@app/lib/errors";
import { getMinExpiresIn, removeTrailingSlash } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { safeRequest } from "@app/lib/validator";
import { getUserAgentType } from "@app/server/plugins/audit-log";
import { TAuthTokenServiceFactory } from "@app/services/auth-token/auth-token-service";
import { getUserAllowedMfaMethods, isIdpMfaTrusted, isMfaRequired } from "@app/services/auth/auth-fns";
import { AuthModeJwtTokenPayload } from "@app/services/auth/auth-type";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TUserAliasDALFactory } from "@app/services/user-alias/user-alias-dal";
import { UserAliasType } from "@app/services/user-alias/user-alias-types";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TOauthAuthorizationDALFactory, TOauthAuthorizationRow } from "./oauth-authorization-dal";
import { TOauthClientDALFactory } from "./oauth-client-dal";
import {
  assertOrgAllowsMcp,
  assertValidOauthClientGrantConfig,
  canonicalizeOauthResourceUrl,
  computePkceChallenge,
  getMcpOauthUrls,
  getOauthClientIdFromSessionUserAgent,
  getOauthClientSessionUserAgent,
  hasClientAuthorityChanged,
  hasWithdrawnTokenExchangeTrust,
  isClientMetadataDocumentUrl,
  isRegisteredRedirectUri,
  OauthClientMetadataDocumentSchema,
  PKCE_CODE_VERIFIER_REGEX
} from "./oauth-client-fns";
import {
  DEFAULT_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  DEFAULT_OAUTH_GRANT_TYPES,
  OauthAuthorizationCodePayloadSchema,
  OauthAuthorizationResource,
  OauthDelegationMode,
  OauthGrantType,
  OauthTokenType,
  PUBLIC_OAUTH_CLIENT_ACCESS_TOKEN_TTL_SECONDS,
  TCreateOauthClientDTO,
  TOauthAuthorizeInfoDTO,
  TOauthConsentDTO,
  TOauthProviderResource,
  TOauthRefreshJwtTokenPayload,
  TOauthResourceConsentDTO,
  TOauthTokenExchangeDTO,
  TListMcpConnectionsDTO,
  TRevokeMcpConnectionDTO,
  TUpdateOauthClientDTO
} from "./oauth-client-types";
import { TOauthResourceProviderRegistry } from "./oauth-resource-provider-types";
import { getOauthScopeDescriptions, OAUTH_SCOPE_DEFINITIONS, OauthScope, parseOauthScopeString } from "./oauth-scope";
import { OauthTokenError, OauthTokenErrorCode } from "./oauth-token-error";
import { verifySubjectToken } from "./oauth-token-exchange-fns";

type TOauthClientServiceFactoryDep = {
  oauthClientDAL: TOauthClientDALFactory;
  oauthAuthorizationDAL: Pick<
    TOauthAuthorizationDALFactory,
    "transaction" | "create" | "insertIfMissing" | "findByOrg" | "findOneInOrg" | "findOne"
  >;
  oauthResourceProviders: TOauthResourceProviderRegistry;
  actorContextService: TActorContextService;
  ssoSessionService: TSsoSessionService;
  orgPermissionService: TOrgPermissionService;
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiry" | "getItem" | "deleteItem">;
  tokenService: Pick<
    TAuthTokenServiceFactory,
    | "getUserTokenSession"
    | "createUserTokenSession"
    | "getUserTokenSessionById"
    | "validateRefreshToken"
    | "validateRefreshTokenAccess"
    | "rotateRefreshToken"
    | "revokeSessionsByUserAgent"
    | "revokeMySessionById"
    | "fnValidateJwtIdentity"
    | "markSessionUsed"
  >;
  orgDAL: Pick<TOrgDALFactory, "findById" | "findEffectiveOrgMembership">;
  userDAL: Pick<TUserDALFactory, "findById">;
  oidcConfigDAL: Pick<TOidcConfigDALFactory, "findOne">;
  userAliasDAL: Pick<TUserAliasDALFactory, "findOne">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
};

export type TOauthClientServiceFactory = ReturnType<typeof oauthClientServiceFactory>;

const sanitizeOauthClient = (client: TOauthClients) => {
  const { clientSecretHash, ...rest } = client;
  return rest;
};

const getGrantTypes = (client: Pick<TOauthClients, "grantTypes">) => client.grantTypes as OauthGrantType[];

// What the authorization code and refresh grants need from a client: an application an admin registered here, or a
// public client described by its metadata document. A public client belongs to no org; the user grants it the one
// they are signed in to.
type TAuthorizationClient = Pick<
  TOauthClients,
  "clientId" | "name" | "description" | "redirectUris" | "requirePkce" | "grantTypes" | "accessTokenTTL"
> & { orgId: string | null };

// A public client has no secret: PKCE proves it started the flow it finishes, and only it holds its refresh token.
const PUBLIC_CLIENT_GRANT_CONFIG = {
  requirePkce: true,
  grantTypes: [...DEFAULT_OAUTH_GRANT_TYPES],
  accessTokenTTL: PUBLIC_OAUTH_CLIENT_ACCESS_TOKEN_TTL_SECONDS
};

const expiresInToSeconds = (expiresIn: string | number) =>
  typeof expiresIn === "number" ? expiresIn : Math.floor(ms(expiresIn) / 1000);

const assertAccessTokenTtlWithinInstanceLimit = (accessTokenTTL?: number) => {
  if (accessTokenTTL === undefined) return;

  const instanceLimit = expiresInToSeconds(getConfig().JWT_AUTH_LIFETIME);
  if (accessTokenTTL > instanceLimit) {
    throw new BadRequestError({
      message: `The access token lifetime cannot exceed ${instanceLimit} seconds.`
    });
  }
};

type TOauthTokenClaims = {
  authMethod: AuthMethod;
  userId: string;
  tokenVersionId: string;
  organizationId: string;
  issuingRootOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  resource?: string;
  resourceKind?: TOauthProviderResource;
} & ({ scopes: string[]; delegation?: never } | { delegation: OauthDelegationMode.Full; scopes?: never });

type TGrantConfigInput = {
  grantTypes?: OauthGrantType[];
  redirectUris?: string[];
  requirePkce?: boolean;
  tokenExchangeAudience?: string | null;
  tokenExchangeIdpSatisfiesMfa?: boolean;
};

const signOauthToken = (
  claims: TOauthTokenClaims & {
    oauthClientId: string;
    tokenType: AuthTokenType.ACCESS_TOKEN | AuthTokenType.REFRESH_TOKEN;
    version: number;
  },
  expiresIn: string | number
) => {
  const appCfg = getConfig();
  const isAccessToken = claims.tokenType === AuthTokenType.ACCESS_TOKEN;
  return crypto.jwt().sign(
    {
      authMethod: claims.authMethod,
      authTokenType: claims.tokenType,
      userId: claims.userId,
      tokenVersionId: claims.tokenVersionId,
      // Access tokens are validated against the session's accessVersion, refresh tokens against its
      // refreshVersion. Emit whichever claim matches this token's type under its expected name.
      ...(isAccessToken ? { accessVersion: claims.version } : { refreshVersion: claims.version }),
      organizationId: claims.organizationId,
      issuingRootOrgId: claims.issuingRootOrgId,
      isMfaVerified: claims.isMfaVerified,
      mfaMethod: claims.mfaMethod,
      // Marks this as a delegated OAuth token. extractAuth maps tokens carrying this claim to
      // AuthMode.OAUTH so they are rejected by the default first-party JWT middleware.
      oauthClientId: claims.oauthClientId,
      // Exactly one delegation marker per token: `scopes` narrows the ability to what the user
      // consented to, `delegation` carries it unnarrowed. Neither claim means zero permissions, so
      // dropping one by mistake fails closed. See OauthDelegationMode.
      ...(claims.delegation ? { delegation: claims.delegation } : { scopes: claims.scopes }),
      ...(claims.resource ? { aud: claims.resource } : {}),
      // A token for a product's resource is refused by the Infisical API outright (inject-identity), not only by the
      // `aud` path lock, so it stays unusable there even if that lock ever loosens.
      ...(claims.resourceKind ? { oauthResourceKind: claims.resourceKind } : {})
    },
    appCfg.AUTH_SECRET,
    { expiresIn }
  );
};

export const oauthClientServiceFactory = ({
  oauthClientDAL,
  oauthAuthorizationDAL,
  oauthResourceProviders,
  actorContextService,
  ssoSessionService,
  orgPermissionService,
  keyStore,
  tokenService,
  orgDAL,
  userDAL,
  oidcConfigDAL,
  userAliasDAL,
  auditLogService
}: TOauthClientServiceFactoryDep) => {
  // The request carries no context for the client's org, so build one for the user there.
  const $userContextInOrg = ({
    userId,
    user,
    authMethod,
    sessionRootOrgId,
    orgId
  }: {
    userId: string;
    user?: { username: string; email?: string | null };
    authMethod: AuthMethod;
    sessionRootOrgId?: string;
    orgId: string;
  }) =>
    actorContextService.forPrincipal({
      principal: {
        type: ActorType.USER,
        id: userId,
        username: user?.username ?? "",
        email: user?.email ?? null,
        authMethod,
        isSuperAdmin: false,
        sessionRootOrgId
      },
      orgId
    });

  const checkOauthClientPermission = async (actor: TActorContext, action: OrgPermissionActions) => {
    const permission = await orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ParentOrganization
    });

    permission.assert({ action, subject: OrgPermissionSubjects.OauthClients });
  };

  // Token exchange turns externally-issued tokens into Infisical user tokens, so establishing that trust
  // (or handing out a credential for it) changes the org's federation posture, not just an application.
  // `action` goes in the error because it's not obvious why an OAuth change wants SSO permission.
  const checkSsoConfigPermission = async (actor: TActorContext, action: string) => {
    const permission = await orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ParentOrganization
    });

    if (permission.cannot({ action: OrgPermissionSsoActions.Edit, subject: OrgPermissionSubjects.Sso })) {
      throw new ForbiddenRequestError({
        message: `You do not have permission to ${action}. Applications using the '${OauthGrantType.TokenExchange}' grant turn tokens from your organization's identity provider into Infisical user tokens, so managing them also requires permission to edit the organization's SSO configuration.`
      });
    }
  };

  // Loads a client scoped to the actor's org (so one org can never address another's client) and
  // throws a 404 when it is missing. Shared by every management method that operates on an existing
  // client by its database id.
  const getOrgClientOrThrow = async (clientDbId: string, orgId: string) => {
    const client = await oauthClientDAL.findOne({ id: clientDbId, orgId });
    if (!client) throw new NotFoundError({ message: `OAuth client with ID '${clientDbId}' not found` });
    return client;
  };

  // Clients only ever live on a root org, and so do the things these flows read: MFA enforcement, the
  // OIDC SSO config, OIDC user aliases. Asserted rather than assumed, because if sub-orgs are ever
  // allowed to own clients, an exchange would verify subject tokens against the sub-org's own OIDC
  // config and look up aliases in the wrong org.
  const getClientOrg = async (orgId: string): Promise<TOrganizations> => {
    const org = await orgDAL.findById(orgId);
    if (!org) throw new NotFoundError({ message: "OAuth client organization not found" });

    if (org.rootOrgId && org.rootOrgId !== org.id) {
      throw new BadRequestError({
        message:
          "OAuth applications are managed and authorized on the parent organization, not on a sub-organization. Switch to the parent organization and try again."
      });
    }

    return org;
  };

  // Without a live OIDC config there's nothing to verify subject tokens against. Failing at config time
  // puts the message in front of the admin setting the application up.
  //
  // `buildError` is a parameter so the wording lives in one place: registering an application is a bad
  // request from the admin making it, while an exchange hitting this is an org misconfiguration the
  // caller can do nothing about, which the token endpoint has to report in RFC 6749 terms.
  const getActiveOidcConfigOrThrow = async (orgId: string, buildError: (message: string) => Error) => {
    const org = await getClientOrg(orgId);
    const oidcConfig = await oidcConfigDAL.findOne({ orgId: org.id });

    if (!oidcConfig) {
      throw buildError(
        "Token exchange verifies user tokens against your organization's OIDC SSO issuer, and your organization has no OIDC SSO configuration. Set one up under Settings > SSO & Provisioning first."
      );
    }

    if (!oidcConfig.isActive) {
      throw buildError(
        "Token exchange verifies user tokens against your organization's OIDC SSO issuer, and your organization's OIDC SSO is disabled. Enable it under Settings > SSO & Provisioning first."
      );
    }

    return { oidcConfig, org };
  };

  // Register and update ask the same questions of a grant config, so `client` (absent on register) is the
  // only difference between the two callers. The token exchange gates fire only when the request actually
  // touches that config, so an admin with just OauthClients Edit can still rename an exchange application.
  const resolveGrantConfig = async ({
    dto,
    actor,
    client,
    ssoPermissionAction
  }: {
    dto: TGrantConfigInput;
    actor: TActorContext;
    client?: TOauthClients;
    ssoPermissionAction: string;
  }) => {
    const storedGrantTypes = client ? getGrantTypes(client) : [];

    const grantTypes = dto.grantTypes ?? storedGrantTypes;
    const wasTokenExchangeEnabled = storedGrantTypes.includes(OauthGrantType.TokenExchange);
    const isTokenExchangeEnabled = grantTypes.includes(OauthGrantType.TokenExchange);
    const isRedirectBased = grantTypes.includes(OauthGrantType.AuthorizationCode);

    const redirectUris = dto.redirectUris ?? client?.redirectUris ?? [];
    const tokenExchangeAudience =
      dto.tokenExchangeAudience !== undefined ? dto.tokenExchangeAudience : (client?.tokenExchangeAudience ?? null);
    const tokenExchangeIdpSatisfiesMfa =
      dto.tokenExchangeIdpSatisfiesMfa ?? client?.tokenExchangeIdpSatisfiesMfa ?? false;

    const establishesTokenExchangeTrust =
      isTokenExchangeEnabled &&
      (dto.grantTypes !== undefined ||
        dto.tokenExchangeAudience !== undefined ||
        dto.tokenExchangeIdpSatisfiesMfa !== undefined);

    if (establishesTokenExchangeTrust) await checkSsoConfigPermission(actor, ssoPermissionAction);

    assertValidOauthClientGrantConfig({
      grantTypes,
      resolved: { redirectUris, tokenExchangeAudience },
      supplied: {
        redirectUris: dto.redirectUris,
        requirePkce: dto.requirePkce,
        tokenExchangeAudience: dto.tokenExchangeAudience,
        tokenExchangeIdpSatisfiesMfa: dto.tokenExchangeIdpSatisfiesMfa
      }
    });

    if (establishesTokenExchangeTrust) {
      await getActiveOidcConfigOrThrow(actor.org.id, (message) => new BadRequestError({ message }));
    }

    return {
      grantTypes,
      isRedirectBased,
      isTokenExchangeEnabled,
      wasTokenExchangeEnabled,
      redirectUris,
      tokenExchangeAudience,
      tokenExchangeIdpSatisfiesMfa
    };
  };

  const createOauthClient = async (dto: TCreateOauthClientDTO, actor: TActorContext) => {
    await checkOauthClientPermission(actor, OrgPermissionActions.Create);

    assertAccessTokenTtlWithinInstanceLimit(dto.accessTokenTTL);

    const { grantTypes, isTokenExchangeEnabled, redirectUris, tokenExchangeAudience, tokenExchangeIdpSatisfiesMfa } =
      await resolveGrantConfig({
        dto,
        actor,
        ssoPermissionAction: "register an OAuth application that uses token exchange"
      });

    const appCfg = getConfig();
    const clientId = `oauth_client_${crypto.randomBytes(16).toString("hex")}`;
    const clientSecret = crypto.randomBytes(32).toString("hex");
    const clientSecretHash = await crypto.hashing().createHash(clientSecret, appCfg.SALT_ROUNDS);

    const client = await oauthClientDAL.create({
      orgId: actor.org.id,
      name: dto.name,
      description: dto.description,
      clientId,
      clientSecretHash,
      clientSecretPrefix: clientSecret.slice(0, 4),
      grantTypes,
      redirectUris,
      requirePkce: dto.requirePkce ?? false,
      accessTokenTTL: dto.accessTokenTTL ?? DEFAULT_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      tokenExchangeAudience: isTokenExchangeEnabled ? tokenExchangeAudience : null,
      tokenExchangeIdpSatisfiesMfa: isTokenExchangeEnabled ? tokenExchangeIdpSatisfiesMfa : false
    });

    return { client: sanitizeOauthClient(client), clientSecret };
  };

  const listOauthClients = async (actor: TActorContext) => {
    await checkOauthClientPermission(actor, OrgPermissionActions.Read);

    const clients = await oauthClientDAL.find({ orgId: actor.org.id });

    return clients.map(sanitizeOauthClient);
  };

  const getOauthClientById = async (clientDbId: string, actor: TActorContext) => {
    await checkOauthClientPermission(actor, OrgPermissionActions.Read);

    const client = await getOrgClientOrThrow(clientDbId, actor.org.id);

    return sanitizeOauthClient(client);
  };

  const updateOauthClient = async (dto: TUpdateOauthClientDTO, actor: TActorContext) => {
    await checkOauthClientPermission(actor, OrgPermissionActions.Edit);

    assertAccessTokenTtlWithinInstanceLimit(dto.accessTokenTTL);

    const client = await getOrgClientOrThrow(dto.clientDbId, actor.org.id);

    const {
      grantTypes,
      isRedirectBased,
      isTokenExchangeEnabled,
      wasTokenExchangeEnabled,
      tokenExchangeAudience,
      tokenExchangeIdpSatisfiesMfa
    } = await resolveGrantConfig({
      dto,
      actor,
      client,
      ssoPermissionAction: "change the token exchange configuration of an OAuth application"
    });

    const nextTokenExchangeAudience = isTokenExchangeEnabled ? tokenExchangeAudience : null;
    const nextTokenExchangeIdpSatisfiesMfa = isTokenExchangeEnabled ? tokenExchangeIdpSatisfiesMfa : false;

    const isTrustWithdrawn = hasWithdrawnTokenExchangeTrust(
      {
        isEnabled: wasTokenExchangeEnabled,
        audience: client.tokenExchangeAudience,
        idpSatisfiesMfa: client.tokenExchangeIdpSatisfiesMfa
      },
      {
        isEnabled: isTokenExchangeEnabled,
        audience: nextTokenExchangeAudience,
        idpSatisfiesMfa: nextTokenExchangeIdpSatisfiesMfa
      }
    );

    const updatedClient = await oauthClientDAL.transaction(async (tx) => {
      const updated = await oauthClientDAL.updateById(
        client.id,
        {
          name: dto.name,
          description: dto.description,
          grantTypes: dto.grantTypes ? grantTypes : undefined,
          redirectUris: isRedirectBased ? dto.redirectUris : [],
          requirePkce: isRedirectBased ? dto.requirePkce : false,
          accessTokenTTL: dto.accessTokenTTL,
          tokenExchangeAudience: nextTokenExchangeAudience,
          tokenExchangeIdpSatisfiesMfa: nextTokenExchangeIdpSatisfiesMfa
        },
        tx
      );

      if (isTrustWithdrawn) {
        await tokenService.revokeSessionsByUserAgent(getOauthClientSessionUserAgent(client.clientId), tx);
      }

      return updated;
    });

    return sanitizeOauthClient(updatedClient);
  };

  const deleteOauthClient = async (clientDbId: string, actor: TActorContext) => {
    await checkOauthClientPermission(actor, OrgPermissionActions.Delete);

    const client = await getOrgClientOrThrow(clientDbId, actor.org.id);

    const deletedClient = await oauthClientDAL.transaction(async (tx) => {
      const deleted = await oauthClientDAL.deleteById(client.id, tx);
      await tokenService.revokeSessionsByUserAgent(getOauthClientSessionUserAgent(client.clientId), tx);

      return deleted;
    });

    return sanitizeOauthClient(deletedClient);
  };

  const rotateOauthClientSecret = async (clientDbId: string, actor: TActorContext) => {
    await checkOauthClientPermission(actor, OrgPermissionActions.Edit);

    const client = await getOrgClientOrThrow(clientDbId, actor.org.id);

    const usesTokenExchange = getGrantTypes(client).includes(OauthGrantType.TokenExchange);

    if (usesTokenExchange) {
      await checkSsoConfigPermission(actor, "rotate the secret of an OAuth application that uses token exchange");
    }

    const appCfg = getConfig();
    const clientSecret = crypto.randomBytes(32).toString("hex");
    const clientSecretHash = await crypto.hashing().createHash(clientSecret, appCfg.SALT_ROUNDS);

    const updatedClient = await oauthClientDAL.transaction(async (tx) => {
      const updated = await oauthClientDAL.updateById(
        client.id,
        {
          clientSecretHash,
          clientSecretPrefix: clientSecret.slice(0, 4)
        },
        tx
      );

      if (usesTokenExchange) {
        await tokenService.revokeSessionsByUserAgent(getOauthClientSessionUserAgent(client.clientId), tx);
      }

      return updated;
    });

    return { client: sanitizeOauthClient(updatedClient), clientSecret };
  };

  const assertGrantEnabled = (
    client: Pick<TOauthClients, "grantTypes">,
    grantType: OauthGrantType,
    buildError: (message: string) => Error
  ) => {
    if (!getGrantTypes(client).includes(grantType)) {
      throw buildError(`This application is not registered for the '${grantType}' grant type.`);
    }
  };

  // Fetched on every authorization request rather than cached: the user is in the flow, so a client that changed its
  // metadata takes effect at once, and the token endpoint never needs the document.
  const getMetadataDocumentClient = async (clientId: string): Promise<TAuthorizationClient> => {
    const { hostname } = new URL(clientId);

    let document: unknown;
    try {
      // Anyone can name this URL, without signing in. A proxy would resolve the host again and undo the address check.
      ({ data: document } = await safeRequest.get<unknown>(clientId, {
        requirePublicAddress: true,
        forceDirectEgress: true,
        timeout: 10_000,
        maxContentLength: 64 * 1024,
        headers: { Accept: "application/json" }
      }));
    } catch (error) {
      logger.warn(error, `Failed to fetch OAuth client metadata document [hostname=${hostname}]`);
      throw new BadRequestError({
        message: `Could not load this application's details from '${hostname}'. Try connecting again, and contact the application's developer if it keeps failing.`
      });
    }

    const parsed = OauthClientMetadataDocumentSchema.safeParse(document);
    if (!parsed.success || parsed.data.client_id !== clientId) {
      throw new BadRequestError({
        message: `The application details at '${hostname}' are not a valid OAuth client metadata document for this application, so it cannot be authorized.`
      });
    }

    return {
      ...PUBLIC_CLIENT_GRANT_CONFIG,
      clientId,
      name: parsed.data.client_name,
      description: null,
      redirectUris: parsed.data.redirect_uris,
      orgId: null
    };
  };

  const getAuthorizationClient = async (clientId: string): Promise<TAuthorizationClient> => {
    if (isClientMetadataDocumentUrl(clientId)) return getMetadataDocumentClient(clientId);

    const client = await oauthClientDAL.findOne({ clientId });
    if (!client) throw new UnauthorizedError({ message: "OAuth client not found" });
    return client;
  };

  // Validates the request a user is about to consent to, and returns the resource (RFC 8707) to bind the token to.
  const assertValidAuthorizationRequest = (
    client: TAuthorizationClient,
    { redirectUri, resource }: { redirectUri: string; resource?: string }
  ) => {
    assertGrantEnabled(client, OauthGrantType.AuthorizationCode, (message) => new BadRequestError({ message }));

    if (!isRegisteredRedirectUri(client.redirectUris, redirectUri)) {
      throw new BadRequestError({ message: "Redirect URI is not registered for this OAuth client" });
    }

    if (resource === undefined) {
      // No admin reviewed a public client, so the MCP server is the only thing it can be granted.
      if (!client.orgId) {
        throw new BadRequestError({
          message: `This application can only be given access to the Infisical MCP server, and its request does not name it. The application must send 'resource=${getMcpOauthUrls().mcpResource}'.`
        });
      }
      return undefined;
    }

    const { mcpResource } = getMcpOauthUrls();
    if (removeTrailingSlash(resource) !== mcpResource) {
      throw new BadRequestError({
        message: `Unsupported resource '${resource}'. The only resource tokens can be issued for is '${mcpResource}'.`
      });
    }

    return mcpResource;
  };

  // Rejects any scope we don't recognize (RFC 6749 invalid_scope) rather than silently dropping it and issuing a token
  // narrower than the client expects.
  const parseRequestedScopes = (scope: string | undefined, boundResource: string | undefined) => {
    const { granted, invalid } = parseOauthScopeString(scope);
    if (invalid.length) {
      throw new BadRequestError({ message: `Unsupported OAuth scope(s): ${invalid.join(", ")}` });
    }

    const mcpOnlyScopes = granted.filter((grantedScope) => OAUTH_SCOPE_DEFINITIONS[grantedScope].mcpOnly);
    if (!boundResource && mcpOnlyScopes.length) {
      throw new BadRequestError({
        message: `The ${mcpOnlyScopes.join(", ")} scope(s) can only be granted to clients of the Infisical MCP server.`
      });
    }

    return granted;
  };

  const getAuthorizeInfo = async ({ clientId, redirectUri, scope, resource }: TOauthAuthorizeInfoDTO) => {
    const client = await getAuthorizationClient(clientId);
    const boundResource = assertValidAuthorizationRequest(client, { redirectUri, resource });

    // Surface scope problems up front so the consent screen can refuse rather than letting the
    // user approve a request that authorizeConsent will reject anyway.
    const granted = parseRequestedScopes(scope, boundResource);

    // A registered client's org is known before sign-in, so its consent page can refuse up front. Not named, because
    // this endpoint has no session. A public client's org is the user's, which the consent page checks itself.
    if (client.orgId && boundResource && !(await getClientOrg(client.orgId)).mcpEnabled) {
      throw new ForbiddenRequestError({
        message:
          "MCP access is turned off for the organization this application belongs to. An organization admin can turn it back on in Organization Settings."
      });
    }

    return {
      clientName: client.name,
      clientDescription: client.description,
      // The consent screen names where a public client's details came from, since nobody in the org vetted them.
      publicClientHost: client.orgId ? null : new URL(client.clientId).hostname,
      requirePkce: client.requirePkce,
      requestedScopes: getOauthScopeDescriptions(granted)
    };
  };

  const assertSsoSessionAllowed = async (actor: TActorContext) => {
    const refusal = await ssoSessionService.findSsoSessionRefusal(actor);
    if (refusal) {
      throw new ForbiddenRequestError({
        message: refusal.message,
        ...(refusal.name === FOREIGN_SSO_SESSION_ERROR_NAME ? { name: FOREIGN_SSO_SESSION_ERROR_NAME } : {})
      });
    }
  };

  // What every consent checks about the person consenting, in the org the grant is for: the session's SSO standing there,
  // membership, and MFA. The consent endpoints authenticate with AuthMode.JWT, which also accepts the pre-MFA access token
  // issued right after password verification (organization not yet selected, MFA not yet completed). Issuing a delegation
  // code from such a session would let anyone holding only the password mint OAuth tokens, bypassing MFA entirely. So we
  // re-derive whether MFA is required for this user in the org and reject the request unless the session actually completed
  // the matching MFA challenge, or the org trusts the MFA its IdP performed, the same waiver org selection applies.
  const $assertUserMayConsent = async (
    dto: Pick<
      TOauthConsentDTO,
      "userId" | "authMethod" | "issuingRootOrgId" | "isMfaVerified" | "mfaMethod" | "idpMfaOrgId"
    >,
    orgId: string
  ) => {
    const user = await userDAL.findById(dto.userId);
    const consentActor = await $userContextInOrg({
      userId: dto.userId,
      user,
      authMethod: dto.authMethod,
      sessionRootOrgId: dto.issuingRootOrgId,
      orgId
    });

    // A session the org's sign-in policy refuses (enforced SSO, or another org's IdP) can't consent for it.
    await assertSsoSessionAllowed(consentActor);

    // Called only for its side effects: it throws if the consenting user is not a member of the org. The returned ability
    // is intentionally unused here; scope narrowing happens later when the delegated token builds its permission.
    await orgPermissionService.getOrgPermission({
      actor: consentActor,
      scope: OrganizationActionScope.ParentOrganization
    });

    const org = await getClientOrg(orgId);
    if (!user) throw new UnauthorizedError({ message: "User not found" });

    const allowedMfaMethods = getUserAllowedMfaMethods(org, user);
    const isMfaSatisfiedByIdp = isIdpMfaTrusted({ org, authMethod: dto.authMethod, idpMfaOrgId: dto.idpMfaOrgId });
    if (
      isMfaRequired(org, user) &&
      !isMfaSatisfiedByIdp &&
      (!dto.isMfaVerified || !dto.mfaMethod || !allowedMfaMethods.includes(dto.mfaMethod))
    ) {
      throw new UnauthorizedError({
        message: "Multi-factor authentication is required before authorizing this application"
      });
    }

    return { user, org };
  };

  const $toCallbackUrl = (redirectUri: string, params: { code: string } | { error: string }, state?: string) => {
    const callbackUrl = new URL(redirectUri);
    if ("code" in params) callbackUrl.searchParams.set("code", params.code);
    else callbackUrl.searchParams.set("error", params.error);
    if (state) callbackUrl.searchParams.set("state", state);
    return callbackUrl.toString();
  };

  const authorizeConsent = async (dto: TOauthConsentDTO) => {
    const client = await getAuthorizationClient(dto.clientId);
    const resource = assertValidAuthorizationRequest(client, dto);
    const orgId = client.orgId ?? dto.orgId;

    if (client.requirePkce && !dto.codeChallenge) {
      throw new BadRequestError({ message: "This OAuth client requires PKCE (code_challenge is missing)" });
    }

    const grantedScopes = parseRequestedScopes(dto.scope, resource);
    // Checked here, where the token's scopes are decided, and not in parseRequestedScopes: the authorize redirect calls
    // getAuthorizeInfo without the scope, leaving it to the consent page.
    if (resource && !grantedScopes.length) {
      throw new BadRequestError({
        message: `The Infisical MCP server needs at least one scope. Request ${OauthScope.SecretsDescribe}, ${OauthScope.SecretsRead} or ${OauthScope.SecretsWrite}.`
      });
    }

    const { org } = await $assertUserMayConsent(dto, orgId);
    if (resource) assertOrgAllowsMcp(org);

    // Each MCP consent gets its own session. Sessions are otherwise shared per user, IP and client, so a second connection
    // (another org, another config) would rotate the first one's refresh token, and its next refresh would look like
    // token reuse and end both. It also gives each MCP connection its own row on the organization's connections list,
    // with its own access level. The row is written in the session's transaction because the shared lookup skips MCP
    // sessions by that row, so a REST consent made before this code is exchanged can't land on the session either.
    const sessionDetails = {
      userId: dto.userId,
      ip: dto.ip,
      userAgent: getOauthClientSessionUserAgent(client.clientId)
    };
    const tokenSession = resource
      ? await oauthAuthorizationDAL.transaction(async (tx) => {
          const session = await tokenService.createUserTokenSession(sessionDetails, tx);
          if (session) {
            await oauthAuthorizationDAL.create(
              {
                sessionId: session.id,
                orgId,
                clientName: client.name,
                scopes: grantedScopes,
                resource: OauthAuthorizationResource.Mcp
              },
              tx
            );
          }
          return session;
        })
      : await tokenService.getUserTokenSession(sessionDetails, undefined, { skipMcpSessions: true });
    if (!tokenSession) throw new BadRequestError({ message: "Failed to create user token session" });

    const code = crypto.randomBytes(32).toString("hex");
    await keyStore.setItemWithExpiry(
      KeyStorePrefixes.OauthAuthorizationCode(code),
      KeyStoreTtls.OauthAuthorizationCodeInSeconds,
      JSON.stringify({
        clientId: client.clientId,
        orgId,
        userId: dto.userId,
        authMethod: dto.authMethod,
        issuingRootOrgId: dto.issuingRootOrgId,
        isMfaVerified: dto.isMfaVerified,
        mfaMethod: dto.mfaMethod,
        tokenVersionId: tokenSession.id,
        redirectUri: dto.redirectUri,
        codeChallenge: dto.codeChallenge,
        codeChallengeMethod: dto.codeChallengeMethod,
        scopes: grantedScopes,
        resource
      })
    );

    return {
      callbackUrl: $toCallbackUrl(dto.redirectUri, { code }, dto.state),
      clientName: client.name,
      orgId,
      scopes: grantedScopes,
      resource
    };
  };

  // Infisical's own MCP server and the products' resources share one /authorize. A resource that isn't the MCP server goes
  // to the product's consent page without being looked up, so this unauthenticated redirect never says which URLs
  // belong to a customer; the page decides after sign-in, inside the user's own orgs.
  const $providerFor = (resource: string | undefined) => {
    if (resource === undefined) return null;
    const { mcpResource } = getMcpOauthUrls();
    if (removeTrailingSlash(resource) === mcpResource) return null;
    // A spelling of the MCP server's URL (another case, a trailing dot) stays with core, which names the right URL.
    const canonical = canonicalizeOauthResourceUrl(resource);
    if (canonical && canonical === canonicalizeOauthResourceUrl(mcpResource)) return null;
    return oauthResourceProviders[OauthAuthorizationResource.AgentVaultMcp] ?? null;
  };

  // The checks that make a redirect safe to send at all: a known client, the code grant, a registered redirect URI.
  // Shared by every path that ends with a redirect to the client, including a product's refusal and Deny.
  const $assertResourceClient = async (clientId: string, redirectUri: string) => {
    const client = await getAuthorizationClient(clientId);
    assertGrantEnabled(client, OauthGrantType.AuthorizationCode, (message) => new BadRequestError({ message }));
    if (!isRegisteredRedirectUri(client.redirectUris, redirectUri)) {
      throw new BadRequestError({ message: "Redirect URI is not registered for this OAuth client" });
    }
    return client;
  };

  const getAuthorizeRedirect = async ({
    clientId,
    redirectUri,
    resource,
    codeChallengeMethod
  }: {
    clientId: string;
    redirectUri: string;
    resource?: string;
    codeChallengeMethod?: string;
  }) => {
    // The product's page checks the client, redirect URI and PKCE itself after sign-in and explains a refusal there,
    // instead of the browser showing a raw error. The redirect is same-origin, so nothing is ever sent to an
    // unregistered redirect URI (RFC 6749 3.1.2.4).
    const provider = $providerFor(resource);
    if (provider) return { requirePkce: false, path: provider.consentPath };

    if (codeChallengeMethod !== undefined && codeChallengeMethod !== "S256") {
      throw new BadRequestError({
        message: `Unsupported code_challenge_method '${codeChallengeMethod}'. Only S256 is supported.`
      });
    }
    const info = await getAuthorizeInfo({ clientId, redirectUri, resource });
    return { requirePkce: info.requirePkce, path: "/organization/oauth-consent" };
  };

  // The app a product's consent page names. Validates the client and redirect URI first, so the page only ever redirects
  // to an address the client registered.
  const getResourceClient = async ({ clientId, redirectUri }: { clientId: string; redirectUri: string }) => {
    const client = await $assertResourceClient(clientId, redirectUri);
    return {
      clientId: client.clientId,
      name: client.name,
      // Shown beside the name for every app, so a self-reported name can't pass as another app.
      host: client.orgId ? null : new URL(client.clientId).hostname,
      // A registered application belongs to one org and can be granted only that org, the same as core consent.
      orgId: client.orgId
    };
  };

  // Builds the redirect for a refusal or Deny (RFC 6749 4.1.2.1). Only after the client and redirect URI were validated.
  const getResourceDenyUrl = async ({
    clientId,
    redirectUri,
    state
  }: {
    clientId: string;
    redirectUri: string;
    state?: string;
  }) => {
    await $assertResourceClient(clientId, redirectUri);
    return $toCallbackUrl(redirectUri, { error: "access_denied" }, state);
  };

  const authorizeResourceConsent = async (dto: TOauthResourceConsentDTO) => {
    const client = await $assertResourceClient(dto.clientId, dto.redirectUri);
    if (!dto.codeChallenge) {
      throw new BadRequestError({ message: "This resource requires PKCE (code_challenge is missing)" });
    }
    if (client.orgId && client.orgId !== dto.orgId) {
      throw new BadRequestError({
        message: "This application belongs to another organization and can only be authorized there."
      });
    }
    if (canonicalizeOauthResourceUrl(dto.resourceUrl) !== dto.resourceUrl) {
      throw new BadRequestError({ message: "The resource URL is not in canonical form." });
    }

    await $assertUserMayConsent(dto, dto.orgId);

    // Its own session, like every MCP connection: shared sessions would rotate each other's refresh tokens.
    const tokenSession = await oauthAuthorizationDAL.transaction(async (tx) => {
      const session = await tokenService.createUserTokenSession(
        { userId: dto.userId, ip: dto.ip, userAgent: getOauthClientSessionUserAgent(client.clientId) },
        tx
      );
      if (!session) return session;
      await oauthAuthorizationDAL.create(
        { sessionId: session.id, orgId: dto.orgId, clientName: client.name, scopes: [], resource: dto.kind },
        tx
      );
      await dto.recordConsent({ tx, tokenSessionId: session.id, clientId: client.clientId, clientName: client.name });
      return session;
    });
    if (!tokenSession) throw new BadRequestError({ message: "Failed to create user token session" });

    const code = crypto.randomBytes(32).toString("hex");
    await keyStore.setItemWithExpiry(
      KeyStorePrefixes.OauthAuthorizationCode(code),
      KeyStoreTtls.OauthAuthorizationCodeInSeconds,
      JSON.stringify({
        clientId: client.clientId,
        orgId: dto.orgId,
        userId: dto.userId,
        authMethod: dto.authMethod,
        issuingRootOrgId: dto.issuingRootOrgId,
        isMfaVerified: dto.isMfaVerified,
        mfaMethod: dto.mfaMethod,
        tokenVersionId: tokenSession.id,
        redirectUri: dto.redirectUri,
        codeChallenge: dto.codeChallenge,
        codeChallengeMethod: dto.codeChallengeMethod,
        scopes: [],
        resource: dto.resourceUrl,
        resourceKind: dto.kind
      })
    );

    return {
      callbackUrl: $toCallbackUrl(dto.redirectUri, { code }, dto.state),
      clientId: client.clientId,
      clientName: client.name,
      tokenSessionId: tokenSession.id
    };
  };

  // The only way a product accepts a token issued for its resource; products never decode one themselves. Every refusal
  // is a plain UnauthorizedError, which the caller answers as "sign in again" rather than an outage.
  const verifyResourceAccessToken = async ({
    accessToken,
    kind,
    orgId,
    resourceUrl
  }: {
    accessToken: string;
    kind: TOauthProviderResource;
    orgId: string;
    resourceUrl: string;
  }) => {
    const refuse = (message: string) => new UnauthorizedError({ message });

    let token: AuthModeJwtTokenPayload;
    try {
      token = crypto.jwt().verify(accessToken, getConfig().AUTH_SECRET) as AuthModeJwtTokenPayload;
    } catch {
      throw refuse("The access token is invalid or has expired. Sign in again.");
    }

    if (
      token.authTokenType !== AuthTokenType.ACCESS_TOKEN ||
      !token.oauthClientId ||
      token.oauthResourceKind !== kind ||
      token.aud !== resourceUrl ||
      token.organizationId !== orgId ||
      token.subOrganizationId
    ) {
      throw refuse("This access token was not issued for this server. Sign in again.");
    }

    const validate = async (readFromPrimary: boolean) => {
      const identity = await tokenService.fnValidateJwtIdentity(token, { readFromPrimary });
      // Written in the same transaction as the session, so a retry on the primary reads it there too.
      const authorization = readFromPrimary
        ? await oauthAuthorizationDAL.transaction((tx) =>
            oauthAuthorizationDAL.findOne({ sessionId: token.tokenVersionId }, tx)
          )
        : await oauthAuthorizationDAL.findOne({ sessionId: token.tokenVersionId });
      return { identity, authorization };
    };

    let result: Awaited<ReturnType<typeof validate>>;
    try {
      // A session created a moment ago may not have reached the replica yet; the primary answers for it.
      result = await validate(false)
        .then((found) => (found.authorization ? found : validate(true)))
        .catch((error) => {
          if (error instanceof UnauthorizedError) return validate(true);
          throw error;
        });
    } catch (error) {
      if (
        error instanceof UnauthorizedError ||
        error instanceof ForbiddenRequestError ||
        error instanceof NotFoundError
      ) {
        throw refuse(`This sign-in is no longer valid: ${error.message}`);
      }
      throw error;
    }

    const { identity, authorization } = result;
    if (authorization?.resource !== kind || authorization.orgId !== orgId) {
      throw refuse("This sign-in has ended. Sign in again.");
    }

    // The proxy's own request is what passes the auth plugin, so the org's sign-in policy is applied to the token's
    // user here: the same refusal core's own MCP tokens get on every call.
    const actor = await $userContextInOrg({
      userId: identity.user.id,
      user: identity.user,
      authMethod: token.authMethod,
      sessionRootOrgId: token.issuingRootOrgId,
      orgId
    });
    if (await ssoSessionService.findSsoSessionRefusal(actor)) {
      throw refuse(
        "This organization requires you to sign in with its SSO. Connect the app again and sign in through your organization's SSO."
      );
    }

    void tokenService.markSessionUsed(identity.tokenVersionId, identity.sessionLastUsed).catch((error) => {
      logger.warn(error, `Failed to record the use of an OAuth session [sessionId=${identity.tokenVersionId}]`);
    });

    return {
      userId: identity.user.id,
      tokenSessionId: identity.tokenVersionId,
      oauthClientId: token.oauthClientId,
      expiresAt: token.exp ? new Date(token.exp * 1000) : null
    };
  };

  // Ends a sign-in, and with it every record that points at its session. Returns false when it had already ended.
  const revokeTokenSession = async ({ userId, sessionId }: { userId: string; sessionId: string }) =>
    (await tokenService.revokeMySessionById(userId, sessionId)).length > 0;

  // Every MCP tool call checks this, because turning MCP access off keeps existing connections.
  const assertOrgMcpAccess = async (orgId: string, buildError?: (message: string) => Error) => {
    const org = await requestMemoize(requestMemoKeys.orgFindById(orgId), () => orgDAL.findById(orgId));
    if (!org) throw new NotFoundError({ message: `Organization with ID '${orgId}' not found` });
    assertOrgAllowsMcp(org, buildError);
  };

  const authenticateClient = async (clientId?: string, clientSecret?: string) => {
    const invalidCredentials = (message: string) =>
      new OauthTokenError({ code: OauthTokenErrorCode.InvalidClient, message });

    if (!clientId || !clientSecret) {
      throw invalidCredentials("Missing OAuth client credentials.");
    }

    const client = await oauthClientDAL.findOne({ clientId });
    if (!client) throw invalidCredentials("Invalid OAuth client credentials.");

    const isValidSecret = await crypto.hashing().compareHash(clientSecret, client.clientSecretHash);
    if (!isValidSecret) throw invalidCredentials("Invalid OAuth client credentials.");

    return client;
  };

  // Writes reject a TTL above JWT_AUTH_LIFETIME, but both it and the org's session length can be lowered
  // after the fact, so issuance still caps rather than trusting the stored value. Refresh tokens follow
  // the org alone, since they exist to outlive individual access tokens.
  const resolveTokenLifetimes = (client: Pick<TOauthClients, "accessTokenTTL">, org?: TOrganizations) => {
    const appCfg = getConfig();
    let accessTokenExpiresIn: string | number = getMinExpiresIn(appCfg.JWT_AUTH_LIFETIME, client.accessTokenTTL);
    let refreshTokenExpiresIn: string | number = appCfg.JWT_REFRESH_LIFETIME;

    if (org?.userTokenExpiration) {
      accessTokenExpiresIn = getMinExpiresIn(accessTokenExpiresIn, org.userTokenExpiration);
      refreshTokenExpiresIn = org.userTokenExpiration;
    }

    return { accessTokenExpiresIn, refreshTokenExpiresIn };
  };

  const getTokenLifetimes = async (client: Pick<TOauthClients, "accessTokenTTL">, orgId: string) =>
    resolveTokenLifetimes(client, await orgDAL.findById(orgId));

  // The session was revoked or signed out while the grant was being issued. UnauthorizedError maps to the grant's
  // rejected-grant code, so the client signs in again instead of retrying a server error.
  const $sessionEnded = () =>
    new UnauthorizedError({ name: "InvalidToken", message: "This session is no longer valid. Sign in again." });

  // RFC 8693 token exchange is the SSO login path with the token handed to us directly instead of
  // collected through a browser redirect. With no redirect URI, PKCE or browser session to anchor trust
  // on, the audience check is all that stops any token the issuer signed being replayed here.
  const exchangeSubjectToken = async (
    client: TOauthClients,
    dto: Extract<TOauthTokenExchangeDTO, { grantType: OauthGrantType.TokenExchange }>
  ) => {
    if (!client.tokenExchangeAudience) {
      throw new OauthTokenError({
        code: OauthTokenErrorCode.ServerError,
        message:
          "This application has no token exchange audience configured, so subject tokens cannot be verified. Set one on the application under Organization Settings > OAuth Applications."
      });
    }

    const { oidcConfig, org } = await getActiveOidcConfigOrThrow(
      client.orgId,
      (message) => new OauthTokenError({ code: OauthTokenErrorCode.ServerError, message })
    );

    const { subject } = await verifySubjectToken({
      subjectToken: dto.subjectToken,
      oidcConfig,
      expectedAudience: client.tokenExchangeAudience
    });

    const userAlias = await userAliasDAL.findOne({
      externalId: subject,
      orgId: org.id,
      aliasType: UserAliasType.OIDC
    });

    if (!userAlias) {
      throw new UnauthorizedError({
        message:
          "The user this token identifies has not signed in to Infisical through your organization's OIDC SSO yet. They need to complete a browser sign-in once before an application can act on their behalf."
      });
    }

    if (!userAlias.isEmailVerified) {
      throw new UnauthorizedError({
        message:
          "The user this token identifies has not verified their identity with your organization's OIDC SSO. They need to complete a browser sign-in once before an application can act on their behalf."
      });
    }

    const user = await userDAL.findById(userAlias.userId);
    if (!user) {
      throw new UnauthorizedError({ message: "The user this token identifies no longer has an Infisical account." });
    }

    if (!user.isAccepted) {
      throw new UnauthorizedError({
        message: "The user this token identifies has not completed Infisical account setup."
      });
    }

    if (user.isLocked || (user.temporaryLockDateEnd && new Date() < user.temporaryLockDateEnd)) {
      throw new UnauthorizedError({
        message:
          "The Infisical account for the user this token identifies is locked, so an application cannot act on their behalf. They can unlock it by resetting their password."
      });
    }

    const orgMembership = await orgDAL.findEffectiveOrgMembership({
      actorType: ActorType.USER,
      actorId: user.id,
      orgId: client.orgId,
      acceptAnyStatus: true
    });

    if (!orgMembership) {
      throw new UnauthorizedError({
        message: "The user this token identifies is not a member of this application's organization."
      });
    }

    if (orgMembership.status === OrgMembershipStatus.Invited) {
      throw new UnauthorizedError({
        message:
          "The user this token identifies has been invited to this application's organization but has not joined it yet."
      });
    }

    if (!orgMembership.isActive) {
      throw new UnauthorizedError({
        message:
          "The membership of the user this token identifies has been deactivated in this organization, so an application cannot act on their behalf."
      });
    }

    const exchangeActor = await $userContextInOrg({
      userId: user.id,
      user,
      authMethod: AuthMethod.OIDC,
      orgId: client.orgId
    });
    await assertSsoSessionAllowed(exchangeActor);
    await orgPermissionService.getOrgPermission({
      actor: exchangeActor,
      scope: OrganizationActionScope.ParentOrganization
    });

    if (isMfaRequired(org, user) && !client.tokenExchangeIdpSatisfiesMfa) {
      throw new UnauthorizedError({
        message:
          "Multi-factor authentication is required for this user, and this application has not been marked as relying on an identity provider that enforces it. An organization admin can enable that on the application under Organization Settings > OAuth Applications."
      });
    }

    const tokenSession = await tokenService.getUserTokenSession(
      { userId: user.id, ip: dto.ip, userAgent: getOauthClientSessionUserAgent(client.clientId) },
      undefined,
      { skipMcpSessions: true }
    );
    if (!tokenSession)
      throw new OauthTokenError({
        code: OauthTokenErrorCode.ServerError,
        message: "Failed to create a session for the user this token identifies."
      });

    const currentClient = await oauthClientDAL.findByIdForUpdate(client.id);
    if (hasClientAuthorityChanged(client, currentClient, OauthGrantType.TokenExchange)) {
      await tokenService.revokeSessionsByUserAgent(getOauthClientSessionUserAgent(client.clientId));
      throw new OauthTokenError({
        code: OauthTokenErrorCode.InvalidClient,
        message:
          "This application's credentials or configuration changed while the token was being issued. Retry with the application's current client secret."
      });
    }

    const { accessTokenExpiresIn } = resolveTokenLifetimes(client, org);

    const accessToken = signOauthToken(
      {
        authMethod: AuthMethod.OIDC,
        userId: user.id,
        tokenVersionId: tokenSession.id,
        organizationId: client.orgId,
        issuingRootOrgId: client.orgId,
        isMfaVerified: client.tokenExchangeIdpSatisfiesMfa || undefined,
        delegation: OauthDelegationMode.Full,
        tokenType: AuthTokenType.ACCESS_TOKEN,
        version: tokenSession.accessVersion,
        oauthClientId: client.clientId
      },
      accessTokenExpiresIn
    );

    await auditLogService.createAuditLog({
      ipAddress: dto.ip,
      userAgent: dto.userAgent,
      userAgentType: getUserAgentType(dto.userAgent),
      orgId: client.orgId,
      actor: {
        type: ActorType.USER,
        metadata: {
          userId: user.id,
          email: user.email,
          username: user.username,
          authMethod: AuthMethod.OIDC,
          oauthClientId: client.clientId
        }
      },
      event: {
        type: EventType.OAUTH_CLIENT_TOKEN_EXCHANGE,
        metadata: {
          clientDbId: client.id,
          clientId: client.clientId,
          clientName: client.name,
          subjectUserId: user.id,
          subjectExternalId: subject,
          tokenVersionId: tokenSession.id
        }
      }
    });

    return {
      access_token: accessToken,
      issued_token_type: OauthTokenType.AccessToken,
      token_type: "Bearer" as const,
      expires_in: expiresInToSeconds(accessTokenExpiresIn)
    };
  };

  const exchangeToken = async (dto: TOauthTokenExchangeDTO) => {
    const assertClientGrant = (client: Pick<TOauthClients, "grantTypes">) =>
      assertGrantEnabled(
        client,
        dto.grantType,
        (message) => new OauthTokenError({ code: OauthTokenErrorCode.UnauthorizedClient, message })
      );

    if (dto.grantType === OauthGrantType.TokenExchange) {
      const client = await authenticateClient(dto.clientId, dto.clientSecret);
      assertClientGrant(client);
      return exchangeSubjectToken(client, dto);
    }

    const client =
      dto.clientId && !dto.clientSecret && isClientMetadataDocumentUrl(dto.clientId)
        ? { ...PUBLIC_CLIENT_GRANT_CONFIG, clientId: dto.clientId }
        : await authenticateClient(dto.clientId, dto.clientSecret);
    assertClientGrant(client);

    if (dto.grantType === OauthGrantType.AuthorizationCode) {
      const codeKey = KeyStorePrefixes.OauthAuthorizationCode(dto.code);
      const codePayloadRaw = await keyStore.getItem(codeKey);
      if (!codePayloadRaw) {
        throw new UnauthorizedError({ message: "Invalid or expired authorization code" });
      }

      // One-time use: delete before any further validation
      await keyStore.deleteItem(codeKey);

      const codePayload = await OauthAuthorizationCodePayloadSchema.parseAsync(JSON.parse(codePayloadRaw));

      if (codePayload.clientId !== client.clientId) {
        throw new UnauthorizedError({ message: "Authorization code was not issued to this client" });
      }

      if (!dto.redirectUri || dto.redirectUri !== codePayload.redirectUri) {
        throw new OauthTokenError({ code: OauthTokenErrorCode.InvalidGrant, message: "Redirect URI mismatch." });
      }

      if (codePayload.codeChallenge) {
        if (!dto.codeVerifier) throw new BadRequestError({ message: "Missing PKCE code_verifier" });
        if (!PKCE_CODE_VERIFIER_REGEX.test(dto.codeVerifier)) {
          throw new BadRequestError({
            message: "Invalid PKCE code_verifier: must be 43-128 characters using only [A-Za-z0-9-._~]"
          });
        }
        if (computePkceChallenge(dto.codeVerifier) !== codePayload.codeChallenge) {
          throw new OauthTokenError({ code: OauthTokenErrorCode.InvalidGrant, message: "PKCE challenge mismatch." });
        }
      } else if (client.requirePkce) {
        throw new BadRequestError({ message: "This OAuth client requires PKCE" });
      }

      // A code outlives the consent that issued it, so one issued just before MCP access was turned off is refused here.
      if (codePayload.resource && !codePayload.resourceKind) {
        await assertOrgMcpAccess(
          codePayload.orgId,
          (message) => new OauthTokenError({ code: OauthTokenErrorCode.InvalidGrant, message })
        );
      }

      // Consent may have created this session moments ago, on the primary, and the code is already spent, so a replica that
      // hasn't caught up would end the sign-in.
      const tokenSession = await tokenService.getUserTokenSessionById(codePayload.tokenVersionId, codePayload.userId, {
        readFromPrimary: true
      });
      if (!tokenSession) throw new UnauthorizedError({ message: "User session not found" });

      const { accessTokenExpiresIn, refreshTokenExpiresIn } = await getTokenLifetimes(client, codePayload.orgId);

      const grantedScopes = codePayload.scopes ?? [];

      const sharedClaims = {
        authMethod: codePayload.authMethod,
        userId: codePayload.userId,
        tokenVersionId: tokenSession.id,
        organizationId: codePayload.orgId,
        issuingRootOrgId: codePayload.issuingRootOrgId,
        isMfaVerified: codePayload.isMfaVerified,
        mfaMethod: codePayload.mfaMethod,
        scopes: grantedScopes,
        resource: codePayload.resource,
        resourceKind: codePayload.resourceKind
      };

      const accessToken = signOauthToken(
        {
          ...sharedClaims,
          tokenType: AuthTokenType.ACCESS_TOKEN,
          version: tokenSession.accessVersion,
          oauthClientId: client.clientId
        },
        accessTokenExpiresIn
      );

      const refreshToken = getGrantTypes(client).includes(OauthGrantType.RefreshToken)
        ? signOauthToken(
            {
              ...sharedClaims,
              tokenType: AuthTokenType.REFRESH_TOKEN,
              version: tokenSession.refreshVersion,
              oauthClientId: client.clientId
            },
            refreshTokenExpiresIn
          )
        : undefined;

      return {
        access_token: accessToken,
        token_type: "Bearer" as const,
        expires_in: expiresInToSeconds(accessTokenExpiresIn),
        ...(refreshToken ? { refresh_token: refreshToken } : {}),
        scope: grantedScopes.join(" ")
      };
    }

    const { decodedToken, tokenVersion, isGraceHit } = await tokenService.validateRefreshToken(dto.refreshToken, {
      allowOauthClientToken: true
    });
    const oauthDecodedToken = decodedToken as TOauthRefreshJwtTokenPayload;

    if (oauthDecodedToken.oauthClientId !== client.clientId) {
      throw new UnauthorizedError({ message: "Refresh token was not issued to this client" });
    }

    if (!decodedToken.organizationId) {
      throw new UnauthorizedError({ message: "Invalid refresh token" });
    }

    await tokenService.validateRefreshTokenAccess(decodedToken);

    const { accessTokenExpiresIn, refreshTokenExpiresIn } = await getTokenLifetimes(
      client,
      decodedToken.organizationId
    );

    let refreshToken: string | undefined;

    // Carry the originally-granted scopes forward; a refresh must never broaden delegation.
    const grantedScopes = oauthDecodedToken.scopes ?? [];

    // A product's resource is chosen by the session's authorization row, not by the token's claims: a token re-signed by a
    // pod from before the claim existed would otherwise lose it and be recorded below as an Infisical MCP connection.
    // A consent a moment ago may not have reached the replica yet, and a missing row would end the sign-in.
    const authorization =
      (await oauthAuthorizationDAL.findOne({ sessionId: tokenVersion.id })) ??
      (oauthDecodedToken.aud
        ? await oauthAuthorizationDAL.transaction((tx) =>
            oauthAuthorizationDAL.findOne({ sessionId: tokenVersion.id }, tx)
          )
        : undefined);
    const resourceKind: TOauthProviderResource | undefined =
      authorization?.resource === OauthAuthorizationResource.AgentVaultMcp
        ? OauthAuthorizationResource.AgentVaultMcp
        : undefined;
    if (resourceKind || oauthDecodedToken.oauthResourceKind) {
      if (!resourceKind || !oauthDecodedToken.aud || authorization?.orgId !== decodedToken.organizationId) {
        throw $sessionEnded();
      }

      const provider = oauthResourceProviders[resourceKind];
      if (!provider) throw $sessionEnded();
      const check = await provider.checkRefresh({
        resourceUrl: oauthDecodedToken.aud,
        orgId: decodedToken.organizationId,
        userId: decodedToken.userId,
        tokenSessionId: tokenVersion.id
      });
      if (check.refused) {
        // Ending the session clears every record that points at it, so the product shows the sign-in as ended.
        await tokenService.revokeMySessionById(decodedToken.userId, tokenVersion.id);
        throw new UnauthorizedError({ name: "InvalidToken", message: check.reason });
      }
    }

    // Consent records new MCP connections. One made before oauth_authorizations existed gets its row here, from its
    // token's claims; a public client's name is only known at consent, so it is named after its host. An organization's
    // own application may have shared that older session with a REST grant, which revoking the connection ends too.
    // That is still better than MCP access an admin can't see or revoke.
    if (oauthDecodedToken.aud && !resourceKind) {
      const isRecorded = await oauthAuthorizationDAL.insertIfMissing({
        sessionId: tokenVersion.id,
        orgId: decodedToken.organizationId,
        clientName: "name" in client ? client.name : new URL(client.clientId).hostname,
        scopes: grantedScopes,
        resource: OauthAuthorizationResource.Mcp
      });
      if (!isRecorded) throw $sessionEnded();
    }

    const sharedClaims = {
      authMethod: decodedToken.authMethod,
      userId: decodedToken.userId,
      tokenVersionId: tokenVersion.id,
      organizationId: decodedToken.organizationId,
      issuingRootOrgId: decodedToken.issuingRootOrgId,
      isMfaVerified: decodedToken.isMfaVerified,
      mfaMethod: decodedToken.mfaMethod,
      scopes: grantedScopes,
      resource: oauthDecodedToken.aud,
      resourceKind
    };

    // A grace hit returns no refresh_token, so the client keeps the one it holds (RFC 6749 section 6). Echoing
    // the presented token back would let a late grace response overwrite the newer token a concurrent
    // request was just issued, and the next refresh with it would revoke the session as reuse.
    const rotation = isGraceHit ? undefined : await tokenService.rotateRefreshToken(decodedToken, tokenVersion);
    if (rotation && !rotation.isGraceHit) {
      refreshToken = signOauthToken(
        {
          ...sharedClaims,
          tokenType: AuthTokenType.REFRESH_TOKEN,
          version: rotation.updatedSession.refreshVersion,
          oauthClientId: client.clientId
        },
        refreshTokenExpiresIn
      );
    }

    const accessToken = signOauthToken(
      {
        ...sharedClaims,
        tokenType: AuthTokenType.ACCESS_TOKEN,
        version: tokenVersion.accessVersion,
        oauthClientId: client.clientId
      },
      accessTokenExpiresIn
    );

    return {
      access_token: accessToken,
      token_type: "Bearer" as const,
      expires_in: expiresInToSeconds(accessTokenExpiresIn),
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      scope: grantedScopes.join(" ")
    };
  };

  const $toMcpConnection = ({
    sessionUserAgent,
    scopes,
    userId,
    email,
    username,
    firstName,
    lastName,
    ...connection
  }: TOauthAuthorizationRow) => ({
    ...connection,
    clientId: getOauthClientIdFromSessionUserAgent(sessionUserAgent),
    scopes: scopes ?? [],
    user: { id: userId, email, username, firstName, lastName }
  });

  // Listing and revoking both need permission to edit settings: the list shows every member's MCP clients and access
  // levels, which is for admins.
  const $assertMcpConnectionPermission = async (actor: TActorContext) => {
    const permission = await orgPermissionService.getOrgPermission({
      actor,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.Settings });
  };

  const listMcpConnections = async ({ actor, offset, limit, search }: TListMcpConnectionsDTO) => {
    await $assertMcpConnectionPermission(actor);

    const { authorizations, totalCount } = await oauthAuthorizationDAL.findByOrg({
      orgId: actor.org.id,
      resource: OauthAuthorizationResource.Mcp,
      search,
      offset,
      limit
    });

    return { connections: authorizations.map($toMcpConnection), totalCount };
  };

  const revokeMcpConnection = async ({ actor, connectionId }: TRevokeMcpConnectionDTO) => {
    await $assertMcpConnectionPermission(actor);

    const connection = await oauthAuthorizationDAL.findOneInOrg({
      orgId: actor.org.id,
      sessionId: connectionId,
      resource: OauthAuthorizationResource.Mcp
    });
    // Deleting the session revokes the connection, and its row goes with it. Missing and revoked a moment ago look the
    // same, so a repeated revoke is a 404 rather than a second audit entry.
    if (!connection || !(await tokenService.revokeMySessionById(connection.userId, connection.id)).length) {
      throw new NotFoundError({ message: `MCP connection with ID '${connectionId}' not found` });
    }

    return $toMcpConnection(connection);
  };

  return {
    createOauthClient,
    listOauthClients,
    getOauthClientById,
    updateOauthClient,
    deleteOauthClient,
    rotateOauthClientSecret,
    getAuthorizeInfo,
    getAuthorizeRedirect,
    getResourceClient,
    getResourceDenyUrl,
    authorizeConsent,
    authorizeResourceConsent,
    verifyResourceAccessToken,
    revokeTokenSession,
    assertOrgMcpAccess,
    exchangeToken,
    listMcpConnections,
    revokeMcpConnection
  };
};
