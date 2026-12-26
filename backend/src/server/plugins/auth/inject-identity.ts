import { requestContext, RequestContextData } from "@fastify/request-context";
import { FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import jwt, { type JwtPayload } from "jsonwebtoken";

import { TServiceTokens, TUsers } from "@app/db/schemas";
import type { TScimService } from "@app/domains/domains";
import type { TActorOrg } from "@app/domains/lib/actor-context";
import {
  type TAccessTokenService,
  type TIdentityAccessTokenJwtPayload
} from "@app/domains/platform/machine-identities/ce/module";
import type { TSessionService } from "@app/domains/platform/user-accounts/ce/module";
import { AuthModeJwtTokenPayload } from "@app/domains/platform/user-accounts/ce/module";
import { isManagedMcpGatewayPath } from "@app/ee/services/agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns";
import { TScimTokenJwtPayload } from "@app/ee/services/scim/scim-types";
import { ActorType, AuthMethod, AuthMode, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { MCP_ENDPOINT_PATH, OauthDelegationMode } from "@app/lib/auth/oauth";
import {
  readClientCertificateHeader,
  TClientCertificateHeaderKeys
} from "@app/lib/certificates/client-certificate-header";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto";
import { BadRequestError, NotFoundError, ScimRequestError, UnauthorizedError } from "@app/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { RequestContextKey } from "@app/lib/request-context/request-context-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import {
  TAgentVaultProxyAccessTokenJwtPayload,
  TGatewayAccessTokenJwtPayload,
  TKmipServerAccessTokenJwtPayload,
  TRelayAccessTokenJwtPayload
} from "@app/services/auth/auth-type";

import { invalidSignatureMessage } from "./invalid-signature-message";

export type TAuthMode =
  | {
      authMode: AuthMode.JWT | AuthMode.OAUTH;
      actorType: ActorType.USER;
      userId: string;
      tokenVersionId: string; // the session id of token used
      // Set for OAuth tokens, whose MCP tool calls keep it current (markSessionUsed).
      sessionLastUsed?: Date;
      user: TUsers;
      orgId: string;
      rootOrgId: string;
      parentOrgId: string;
      // Read by the session check; null when the session has no org. injectActorContext builds the actor context
      // from it, so the org is read once.
      actorOrg: TActorOrg | null;
      authMethod: AuthMethod;
      isMfaVerified?: boolean;
      mfaMethod?: MfaMethod;
      idpMfaOrgId?: string;
      oauthClientId?: string;
      token: AuthModeJwtTokenPayload;
    }
  | {
      authMode: AuthMode.API_KEY;
      authMethod: null;
      actorType: ActorType.USER;
      userId: string;
      user: TUsers;
      orgId: string;
      rootOrgId: string;
      parentOrgId: string;
      token: string;
    }
  | {
      authMode: AuthMode.SERVICE_TOKEN;
      serviceToken: TServiceTokens & { createdByEmail: string };
      actorType: ActorType.SERVICE;
      serviceTokenId: string;
      orgId: string;
      rootOrgId: string;
      parentOrgId: string;
      authMethod: null;
      token: string;
    }
  | {
      authMode: AuthMode.IDENTITY_ACCESS_TOKEN;
      actorType: ActorType.IDENTITY;
      identityId: string;
      identityName: string;
      orgId: string;
      rootOrgId: string;
      parentOrgId: string;
      authMethod: null;
      isInstanceAdmin?: boolean;
      token: TIdentityAccessTokenJwtPayload;
    }
  | {
      authMode: AuthMode.SCIM_TOKEN;
      actorType: ActorType.SCIM_CLIENT;
      scimTokenId: string;
      orgId: string;
      rootOrgId: string;
      parentOrgId: string;
      authMethod: null;
    }
  | {
      authMode: AuthMode.GATEWAY_ACCESS_TOKEN;
      actorType: ActorType.GATEWAY;
      gatewayId: string;
      orgId: string;
      rootOrgId: string;
      parentOrgId: string;
      authMethod: null;
      token: TGatewayAccessTokenJwtPayload;
    }
  | {
      authMode: AuthMode.RELAY_ACCESS_TOKEN;
      actorType: ActorType.RELAY;
      relayId: string;
      orgId: string;
      rootOrgId: string;
      parentOrgId: string;
      authMethod: null;
      token: TRelayAccessTokenJwtPayload;
    }
  | {
      authMode: AuthMode.KMIP_SERVER_ACCESS_TOKEN;
      actorType: ActorType.KMIP_SERVER;
      kmipServerId: string;
      orgId: string;
      rootOrgId: string;
      parentOrgId: string;
      authMethod: null;
      token: TKmipServerAccessTokenJwtPayload;
    }
  | {
      authMode: AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN;
      actorType: ActorType.AGENT_VAULT_PROXY;
      agentVaultProxyId: string;
      orgId: string;
      rootOrgId: string;
      parentOrgId: string;
      authMethod: null;
      token: TAgentVaultProxyAccessTokenJwtPayload;
    };

// A first-party session and a delegated OAuth token have the same auth shape, so a handler that only
// needs the acting user (name, email, session id) should take both rather than narrow on AuthMode.JWT,
// which silently costs the OAuth caller its audit trail or actor metadata.
export const isUserSessionAuth = (
  auth: TAuthMode
): auth is Extract<TAuthMode, { authMode: AuthMode.JWT | AuthMode.OAUTH }> =>
  auth.authMode === AuthMode.JWT || auth.authMode === AuthMode.OAUTH;

export const extractAuth = async (req: FastifyRequest, jwtSecret: string) => {
  const apiKey = req.headers?.["x-api-key"];
  if (apiKey) {
    return { authMode: AuthMode.API_KEY, token: apiKey, actorType: ActorType.USER } as const;
  }
  const authHeader = req.headers?.authorization;
  if (!authHeader) return { authMode: null, token: null };

  const authTokenValue = authHeader.slice(7); // slice of after Bearer
  if (authTokenValue.startsWith("st.")) {
    return {
      authMode: AuthMode.SERVICE_TOKEN,
      token: authTokenValue,
      actorType: ActorType.SERVICE
    } as const;
  }

  let decodedToken: JwtPayload;
  try {
    decodedToken = crypto.jwt().verify(authTokenValue, jwtSecret) as JwtPayload;
  } catch (error) {
    // Rethrown as the same error class so the response keeps its 403 TokenError shape.
    if (error instanceof jwt.JsonWebTokenError && error.message === "invalid signature") {
      throw new jwt.JsonWebTokenError(invalidSignatureMessage(getConfig()));
    }
    throw error;
  }

  switch (decodedToken.authTokenType) {
    case AuthTokenType.ACCESS_TOKEN: {
      // Access tokens from the removed Agent Sentinel (MCP) product were signed as
      // ACCESS_TOKEN with an "mcp" claim and a live token session; without this
      // guard they would fall through and authenticate as a full user JWT session
      // despite having been endpoint-scoped.
      if ("mcp" in decodedToken) {
        throw new UnauthorizedError({
          message: "This token was issued for the removed Agent Sentinel (MCP) product and is no longer accepted"
        });
      }

      if (decodedToken?.oauthResourceKind) {
        throw new UnauthorizedError({
          message: "This token was issued for another server and can't be used with the Infisical API."
        });
      }

      if (decodedToken?.oauthClientId) {
        return {
          authMode: AuthMode.OAUTH,
          token: decodedToken as AuthModeJwtTokenPayload,
          actorType: ActorType.USER
        } as const;
      }

      return {
        authMode: AuthMode.JWT,
        token: decodedToken as AuthModeJwtTokenPayload,
        actorType: ActorType.USER
      } as const;
    }
    case AuthTokenType.API_KEY:
      // throw new Error("API Key auth is no longer supported.");
      return { authMode: AuthMode.API_KEY, token: decodedToken, actorType: ActorType.USER } as const;
    case AuthTokenType.IDENTITY_ACCESS_TOKEN:
      return {
        authMode: AuthMode.IDENTITY_ACCESS_TOKEN,
        token: decodedToken as TIdentityAccessTokenJwtPayload,
        actorType: ActorType.IDENTITY
      } as const;
    case AuthTokenType.SCIM_TOKEN:
      return {
        authMode: AuthMode.SCIM_TOKEN,
        token: decodedToken as TScimTokenJwtPayload,
        actorType: ActorType.SCIM_CLIENT
      } as const;
    case AuthTokenType.GATEWAY_ACCESS_TOKEN:
      return {
        authMode: AuthMode.GATEWAY_ACCESS_TOKEN,
        token: decodedToken as TGatewayAccessTokenJwtPayload,
        actorType: ActorType.GATEWAY
      } as const;
    case AuthTokenType.RELAY_ACCESS_TOKEN:
      return {
        authMode: AuthMode.RELAY_ACCESS_TOKEN,
        token: decodedToken as TRelayAccessTokenJwtPayload,
        actorType: ActorType.RELAY
      } as const;
    case AuthTokenType.KMIP_SERVER_ACCESS_TOKEN:
      return {
        authMode: AuthMode.KMIP_SERVER_ACCESS_TOKEN,
        token: decodedToken as TKmipServerAccessTokenJwtPayload,
        actorType: ActorType.KMIP_SERVER
      } as const;
    case AuthTokenType.AGENT_VAULT_PROXY_ACCESS_TOKEN:
      return {
        authMode: AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN,
        token: decodedToken as TAgentVaultProxyAccessTokenJwtPayload,
        actorType: ActorType.AGENT_VAULT_PROXY
      } as const;
    default:
      return { authMode: null, token: null } as const;
  }
};

// ! Important: You can only 100% count on the `req.actor.orgId` field being present when the auth method is Identity Access Token (Machine Identity).
export const injectIdentity = fp(
  async (
    server: FastifyZodProvider,
    opt: {
      shouldForwardWritesToPrimaryInstance?: boolean;
      sessionService: TSessionService;
      scimService: Pick<TScimService, "checkToken">;
      accessTokenService: Pick<TAccessTokenService, "validate">;
      clientCertificateHeaderKeys: TClientCertificateHeaderKeys;
    }
  ) => {
    server.decorateRequest("auth");
    server.decorateRequest("isAuthVerified", false);
    server.decorateRequest("shouldForwardWritesToPrimaryInstance", Boolean(opt.shouldForwardWritesToPrimaryInstance));

    // Hoisted outside onRequest hook to avoid per-request function allocation on this hot path
    const fireIdentifyForUser = (user: TUsers) => {
      const distinctId = user.username ?? user.email ?? "";
      if (distinctId) {
        void server.services.telemetry.identifyUser(distinctId, {
          email: user.email ?? undefined,
          username: user.username,
          userId: user.id
        });
      }
    };

    // The user read here is the one later reads in the request look up by id, so they get it from the memo.
    const authenticateUserToken = async (token: AuthModeJwtTokenPayload) => {
      const session = await opt.sessionService.authenticateAccessToken(token);
      await requestMemoize(requestMemoKeys.userFindById(session.user.id), async () => session.user);
      return session;
    };

    server.addHook("onRequest", async (req) => {
      const appCfg = getConfig();

      if (opt.shouldForwardWritesToPrimaryInstance && req.method !== "GET") {
        return;
      }

      // Match against the pathname only — req.url includes the query string, which a
      // client can use to smuggle matching substrings and skip auth injection.
      const pathname = req.url.split("?", 1)[0];

      if (
        pathname.startsWith("/.well-known/est") ||
        (pathname.startsWith("/api/v3/auth/") && !pathname.startsWith("/api/v3/auth/select-organization"))
      ) {
        return;
      }

      if (pathname.includes("/scep/") && pathname.includes("pkiclient.exe")) {
        return;
      }

      if (pathname.startsWith("/cep/applications/") || pathname.startsWith("/ces/applications/")) {
        return;
      }

      if (pathname === "/api/v1/oauth/token") {
        return;
      }

      // Authentication is handled on a route-level
      if (pathname === "/api/v1/relays/register-instance-relay") {
        return;
      }

      // Authentication is handled on a route-level (enrollment token in body)
      if (pathname === "/api/v3/gateways/token-auth/enroll") {
        return;
      }

      // Authentication is handled on a route-level (enrollment token / AWS creds in body)
      if (pathname === "/api/v2/relays/login") {
        return;
      }

      // Authentication is handled on a route-level
      if (pathname === "/api/v1/relays/heartbeat-instance-relay") {
        return;
      }

      // Authenticated on the route by an Agent Vault session token, which is not a JWT.
      if (
        pathname === "/api/v1/agent-vault/session/skills" ||
        pathname === "/api/v1/agent-vault/session/services" ||
        pathname === "/api/v1/agent-vault/session/revoke" ||
        pathname === "/api/v1/agent-vault/session/proxy-ca-fingerprints"
      ) {
        return;
      }

      // The managed MCP gateway checks an app's OAuth access token itself, for the gateway its URL names. Only that one
      // route: anything else added under the prefix keeps the ordinary authentication.
      if (isManagedMcpGatewayPath(pathname)) {
        return;
      }

      // Authentication is handled on a route-level here.
      if (pathname.startsWith("/api/v1/workflow-integrations/microsoft-teams/message-endpoint")) {
        return;
      }

      // Tombstoned prefixes for the removed SSH / Agent Sentinel products answer
      // 410 without auth; skip injection so expired or invalid tokens from shipped
      // clients (the CLI always sends one) still receive the explanatory response
      // instead of a 401. Remove together with removed-product-tombstone-router.ts.
      if (pathname.startsWith("/api/v1/ssh/") || pathname.startsWith("/api/v1/ai/mcp/")) {
        return;
      }

      const { authMode, token, actorType } = await extractAuth(req, appCfg.AUTH_SECRET);

      if (!authMode) return;

      switch (authMode) {
        case AuthMode.JWT: {
          const { user, tokenVersionId, orgId, orgName, rootOrgId, parentOrgId, org } =
            await authenticateUserToken(token);
          requestContext.set(RequestContextKey.OrgId, orgId);
          requestContext.set(RequestContextKey.OrgName, orgName);
          requestContext.set(RequestContextKey.UserAuthInfo, {
            userId: user.id,
            email: user.email || "",
            issuingRootOrgId: token.issuingRootOrgId
          });
          req.auth = {
            authMode: AuthMode.JWT,
            user,
            userId: user.id,
            tokenVersionId,
            actorType,
            orgId,
            rootOrgId,
            parentOrgId,
            actorOrg: org,
            authMethod: token.authMethod,
            isMfaVerified: token.isMfaVerified,
            token,
            mfaMethod: token.mfaMethod,
            idpMfaOrgId: token.idpMfaOrgId
          };
          fireIdentifyForUser(user);
          break;
        }
        case AuthMode.OAUTH: {
          if (token.aud && removeTrailingSlash(pathname) !== MCP_ENDPOINT_PATH) {
            throw new UnauthorizedError({
              message: "This token was issued for the Infisical MCP server and can only be used there."
            });
          }

          const { user, tokenVersionId, sessionLastUsed, orgId, orgName, rootOrgId, parentOrgId, org } =
            await authenticateUserToken(token);
          requestContext.set(RequestContextKey.OrgId, orgId);
          requestContext.set(RequestContextKey.OrgName, orgName);
          if (token.delegation !== OauthDelegationMode.Full) {
            requestContext.set(RequestContextKey.OauthScopes, token.scopes ?? []);
          }
          requestContext.set(RequestContextKey.UserAuthInfo, {
            userId: user.id,
            email: user.email || "",
            issuingRootOrgId: token.issuingRootOrgId
          });
          req.auth = {
            authMode: AuthMode.OAUTH,
            user,
            userId: user.id,
            tokenVersionId,
            sessionLastUsed,
            actorType,
            orgId,
            rootOrgId,
            parentOrgId,
            actorOrg: org,
            authMethod: token.authMethod,
            isMfaVerified: token.isMfaVerified,
            mfaMethod: token.mfaMethod,
            oauthClientId: token.oauthClientId,
            token
          };
          fireIdentifyForUser(user);
          break;
        }
        case AuthMode.IDENTITY_ACCESS_TOKEN: {
          const identity = await opt.accessTokenService.validate({
            token,
            ipAddress: req.realIp,
            clientCertificate: readClientCertificateHeader(req.headers, opt.clientCertificateHeaderKeys)
          });
          const isInstanceAdmin = await server.services.instanceConfigService.isInstanceAdminIdentity(
            identity.identityId
          );
          requestContext.set(RequestContextKey.OrgId, identity.orgId);
          requestContext.set(RequestContextKey.OrgName, identity.orgName);
          req.auth = {
            authMode: AuthMode.IDENTITY_ACCESS_TOKEN,
            actorType,
            orgId: identity.orgId,
            rootOrgId: identity.rootOrgId,
            parentOrgId: identity.parentOrgId,
            identityId: identity.identityId,
            identityName: identity.identityName,
            authMethod: null,
            isInstanceAdmin,
            token
          };
          const identityAuthInfo: RequestContextData["identityAuthInfo"] = {
            identityId: identity.identityId,
            identityName: identity.name,
            authMethod: identity.authMethod
          };

          if (token?.identityAuth?.oidc) {
            identityAuthInfo.oidc = token?.identityAuth?.oidc;
          }
          if (token?.identityAuth?.kubernetes) {
            identityAuthInfo.kubernetes = token?.identityAuth?.kubernetes;
          }
          if (token?.identityAuth?.aws) {
            identityAuthInfo.aws = token?.identityAuth?.aws;
          }

          requestContext.set(RequestContextKey.IdentityAuthInfo, identityAuthInfo);

          // Fire-and-forget: enrich PostHog person record for this machine identity
          void server.services.telemetry
            .identifyIdentity(identity.identityId, {
              name: identity.identityName,
              authMethod: identity.authMethod
            })
            .catch((error) => {
              req.log.error(error, `Failed to enrich PostHog identity [identityId=${identity.identityId}]`);
            });

          break;
        }
        case AuthMode.SERVICE_TOKEN: {
          const serviceToken = await server.services.serviceToken.fnValidateServiceToken(token);
          requestContext.set(RequestContextKey.OrgId, serviceToken.orgId);

          req.auth = {
            orgId: serviceToken.orgId,
            rootOrgId: serviceToken.rootOrgId,
            parentOrgId: serviceToken.parentOrgId,
            authMode: AuthMode.SERVICE_TOKEN as const,
            serviceToken,
            serviceTokenId: serviceToken.id,
            actorType,
            authMethod: null,
            token
          };
          break;
        }
        case AuthMode.API_KEY: {
          throw new BadRequestError({
            message: "API key authentication is not supported anymore. Please switch to identity authentication."
          });
        }
        case AuthMode.SCIM_TOKEN: {
          const scimToken = await opt.scimService.checkToken(token.scimTokenId);
          if (scimToken.status === "unknown") throw new UnauthorizedError();
          if (scimToken.status === "expired") {
            throw new ScimRequestError({ detail: "The access token expired", status: 401 });
          }
          const { orgId, scimTokenId } = scimToken;
          requestContext.set(RequestContextKey.OrgId, orgId);

          req.auth = {
            authMode: AuthMode.SCIM_TOKEN,
            actorType,
            scimTokenId,
            orgId,
            authMethod: null,
            // scim cannot be done for sub organization
            rootOrgId: orgId,
            parentOrgId: orgId
          };
          break;
        }
        case AuthMode.GATEWAY_ACCESS_TOKEN: {
          const gateway = await server.services.gatewayRead.findGatewayForToken(token.gatewayId);
          if (!gateway) {
            throw new NotFoundError({ message: `Gateway ${token.gatewayId} not found` });
          }

          if (gateway.tokenVersion !== token.tokenVersion) {
            throw new UnauthorizedError({ message: "Gateway token has been revoked" });
          }

          requestContext.set(RequestContextKey.OrgId, token.orgId);

          req.auth = {
            authMode: AuthMode.GATEWAY_ACCESS_TOKEN,
            actorType,
            gatewayId: token.gatewayId,
            orgId: token.orgId,
            rootOrgId: token.orgId,
            parentOrgId: token.orgId,
            authMethod: null,
            token
          };
          break;
        }
        case AuthMode.RELAY_ACCESS_TOKEN: {
          const relay = await server.services.gatewayRead.findRelayForToken(token.relayId);
          if (!relay) {
            throw new NotFoundError({ message: `Relay with ID ${token.relayId} not found` });
          }

          if (relay.tokenVersion !== token.tokenVersion) {
            throw new UnauthorizedError({ message: "Relay token has been revoked" });
          }

          if (relay.orgId !== token.orgId) {
            throw new UnauthorizedError({ message: "Relay token org mismatch" });
          }

          requestContext.set(RequestContextKey.OrgId, token.orgId);

          req.auth = {
            authMode: AuthMode.RELAY_ACCESS_TOKEN,
            actorType,
            relayId: token.relayId,
            orgId: token.orgId,
            rootOrgId: token.orgId,
            parentOrgId: token.orgId,
            authMethod: null,
            token
          };
          break;
        }
        case AuthMode.KMIP_SERVER_ACCESS_TOKEN: {
          const kmipServer = await server.services.kmipServer.getOrgKmipServer({
            kmipServerId: token.kmipServerId,
            orgId: token.orgId
          });

          if (kmipServer.tokenVersion !== token.tokenVersion) {
            throw new UnauthorizedError({ message: "KMIP server token has been revoked" });
          }

          requestContext.set(RequestContextKey.OrgId, token.orgId);

          req.auth = {
            authMode: AuthMode.KMIP_SERVER_ACCESS_TOKEN,
            actorType,
            kmipServerId: token.kmipServerId,
            orgId: token.orgId,
            rootOrgId: token.orgId,
            parentOrgId: token.orgId,
            authMethod: null,
            token
          };
          break;
        }
        case AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN: {
          const proxy = await server.services.agentVaultProxy.getProxyForAuth(token.agentVaultProxyId);

          // The tokenVersion check is the only kill switch for an issued proxy token, so no proxy route may skip it.
          if (!proxy || proxy.tokenVersion !== token.tokenVersion) {
            throw new UnauthorizedError({
              name: "ProxyTokenRejected",
              message: "This Agent Vault token has been revoked"
            });
          }

          if (proxy.orgId !== token.orgId) {
            throw new UnauthorizedError({
              name: "ProxyTokenRejected",
              message: "Agent Vault proxy token org mismatch"
            });
          }

          requestContext.set(RequestContextKey.OrgId, token.orgId);

          req.auth = {
            authMode: AuthMode.AGENT_VAULT_PROXY_ACCESS_TOKEN,
            actorType,
            agentVaultProxyId: token.agentVaultProxyId,
            orgId: token.orgId,
            rootOrgId: token.orgId,
            parentOrgId: token.orgId,
            authMethod: null,
            token
          };
          break;
        }
        default:
          throw new BadRequestError({ message: "Invalid token strategy provided" });
      }
    });
  }
);
