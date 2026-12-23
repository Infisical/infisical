import { z } from "zod";

import { MAX_OAUTH_CLIENT_ID_LENGTH } from "@app/domains/platform/oauth-server/ce/module";
import {
  AgentVaultMcpAuthorizationRefusal,
  AgentVaultMcpAvailability
} from "@app/ee/services/agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-service";
import {
  AgentVaultCredentialType,
  AgentVaultServiceType,
  AgentVaultSessionSource
} from "@app/ee/services/agent-vault/agent-vault-enums";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ApiDocsTags } from "@app/lib/api-docs/constants";
import { AuthMode } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";
import { authRateLimit, readLimit } from "@app/server/config/rateLimiter";
import { emitAgentVaultTelemetry } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { actorContext } from "./agent-vault-router-fns";
import { AgentVaultProjectIdSchema } from "./agent-vault-schemas";

// The OAuth parameters the app sent to /authorize, passed through by the approval page. Bounded like core's.
const ClientIdSchema = z.string().trim().min(1).max(MAX_OAUTH_CLIENT_ID_LENGTH);
const RedirectUriSchema = z.string().url().max(2048);
const ResourceSchema = z.string().trim().min(1).max(2048);
// MCP tokens carry no scopes; an app's requested scope is accepted and granted none.
const ScopeSchema = z.string().max(1024).optional();
const StateSchema = z.string().max(2048).optional();

const OrgRefSchema = z.object({ id: z.string().uuid(), name: z.string() });

const AuthorizationRequestSchema = z.object({
  app: z.object({
    id: z.string(),
    name: z.string(),
    host: z.string().nullable(),
    key: z.string().nullable()
  }),
  organization: OrgRefSchema.nullable(),
  organizations: OrgRefSchema.array().optional(),
  refusal: z.object({ code: z.nativeEnum(AgentVaultMcpAuthorizationRefusal), message: z.string() }).nullable(),
  project: z.object({ id: z.string(), name: z.string() }).optional(),
  mcpGateway: z.object({ name: z.string(), publicUrl: z.string().nullable(), mcpUrl: z.string() }).optional(),
  services: z
    .object({
      id: z.string().uuid(),
      name: z.string(),
      type: z.nativeEnum(AgentVaultServiceType),
      hostPattern: z.string().nullable(),
      credentialType: z.nativeEnum(AgentVaultCredentialType),
      serverUrl: z.string().nullable(),
      // A database service's server, where an MCP service has serverUrl. Null for an MCP service.
      host: z.string().nullable(),
      database: z.string().nullable(),
      needsPersonalSetup: z.boolean(),
      personalValuesSet: z.boolean(),
      mcpAvailability: z.nativeEnum(AgentVaultMcpAvailability)
    })
    .array()
    .optional()
});

// The approval page behind an MCP gateway: Agent Vault's own /authorize (agent-vault-mcp-oauth-router.ts)
// sends apps here. Signed-in users only, and kept out of the API reference like core's consent routes.
export const registerAgentVaultMcpEndpointRouter = async (server: FastifyZodProvider) => {
  // Always 200 once the app's client ID and redirect URI check out, with a refusal the page shows, so the page can
  // still send the user back to the app. Only the client and redirect URI are errors.
  server.route({
    method: "GET",
    url: "/authorization-requests",
    config: { rateLimit: readLimit },
    schema: {
      hide: true,
      operationId: "getAgentVaultMcpAuthorizationRequest",
      tags: [ApiDocsTags.AgentVaultProxies],
      querystring: z.object({
        client_id: ClientIdSchema,
        redirect_uri: RedirectUriSchema,
        scope: ScopeSchema,
        resource: ResourceSchema,
        orgId: z.string().uuid().optional()
      }),
      response: { 200: z.object({ authorizationRequest: AuthorizationRequestSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      if (req.auth.authMode !== AuthMode.JWT) throw new BadRequestError({ message: "Sign in to continue" });
      const authorizationRequest = await server.services.agentVaultMcpEndpoint.getAuthorizationRequest({
        ctx: actorContext(req),
        userId: req.auth.userId,
        clientId: req.query.client_id,
        redirectUri: req.query.redirect_uri,
        resource: req.query.resource,
        orgId: req.query.orgId
      });
      return { authorizationRequest };
    }
  });

  // RPC-shaped like core's POST /oauth/authorize/consent: it records the user's approval (a sign-in and its MCP
  // session) and answers with where to send the browser, which is the OAuth flow's next step rather than a resource.
  server.route({
    method: "POST",
    url: "/authorizations",
    config: { rateLimit: authRateLimit },
    schema: {
      hide: true,
      operationId: "createAgentVaultMcpAuthorization",
      tags: [ApiDocsTags.AgentVaultProxies],
      body: z.object({
        client_id: ClientIdSchema,
        redirect_uri: RedirectUriSchema,
        state: StateSchema,
        code_challenge: z.string().min(43).max(128),
        code_challenge_method: z.literal("S256"),
        scope: ScopeSchema,
        resource: ResourceSchema,
        orgId: z.string().uuid(),
        projectId: AgentVaultProjectIdSchema.unwrap()
      }),
      response: { 200: z.object({ authorization: z.object({ callbackUrl: z.string() }) }) }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      if (req.auth.authMode !== AuthMode.JWT) throw new BadRequestError({ message: "Sign in to continue" });
      const { user } = req.auth;
      const actorEmail = user.email ?? null;
      const actorName = `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() || (actorEmail ?? user.username);

      const result = await server.services.agentVaultMcpEndpoint.submitAuthorization({
        ctx: actorContext(req),
        clientId: req.body.client_id,
        redirectUri: req.body.redirect_uri,
        state: req.body.state,
        codeChallenge: req.body.code_challenge,
        codeChallengeMethod: req.body.code_challenge_method,
        resource: req.body.resource,
        orgId: req.body.orgId,
        projectId: req.body.projectId,
        userId: req.auth.userId,
        actorName,
        actorEmail,
        authMethod: req.auth.authMethod,
        issuingRootOrgId: req.auth.token.issuingRootOrgId,
        isMfaVerified: req.auth.isMfaVerified,
        mfaMethod: req.auth.mfaMethod,
        idpMfaOrgId: req.auth.idpMfaOrgId,
        ip: req.realIp
      });

      const { client } = result;
      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.body.orgId,
        event: {
          type: EventType.OAUTH_CLIENT_AUTHORIZE,
          metadata: { clientId: client.id, clientName: client.name, scopes: [], resource: result.resourceUrl }
        }
      });
      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.body.orgId,
        projectId: result.projectId,
        event: {
          type: EventType.AGENT_VAULT_SESSION_MINT,
          metadata: {
            sessionId: result.sessionId,
            label: null,
            accessBundleId: null,
            accessBundleName: null,
            expiresAt: null,
            source: AgentVaultSessionSource.App,
            client,
            mcpGatewayName: result.mcpGateway.name,
            publicUrl: result.mcpGateway.publicUrl ?? result.resourceUrl
          }
        }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: PostHogEventTypes.AgentVaultSessionCreated,
        properties: {
          sessionId: result.sessionId,
          accessBundleId: null,
          inlineServiceCount: 0,
          namedServiceCount: 0,
          inlineSkillCount: 0,
          namedSkillCount: 0,
          metadataCount: 0,
          ttlSeconds: null,
          isOnBehalfOfUser: false,
          source: AgentVaultSessionSource.App,
          // A known app's key, or "other": never the client ID, which is a URL anyone can choose.
          clientKey: client.key ?? "other",
          hosting: result.mcpGateway.hosting
        }
      });

      return { authorization: { callbackUrl: result.callbackUrl } };
    }
  });

  // RPC-shaped too: nothing is stored. Builds the access_denied redirect (with state) only for a client and
  // redirect URI that check out, so the page never redirects anywhere the app didn't register.
  server.route({
    method: "POST",
    url: "/authorizations/deny",
    config: { rateLimit: authRateLimit },
    schema: {
      hide: true,
      operationId: "denyAgentVaultMcpAuthorization",
      tags: [ApiDocsTags.AgentVaultProxies],
      body: z.object({
        client_id: ClientIdSchema,
        redirect_uri: RedirectUriSchema,
        state: StateSchema
      }),
      response: { 200: z.object({ authorization: z.object({ callbackUrl: z.string() }) }) }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const callbackUrl = await server.services.agentVaultMcpEndpoint.getDenyUrl({
        clientId: req.body.client_id,
        redirectUri: req.body.redirect_uri,
        state: req.body.state
      });
      return { authorization: { callbackUrl } };
    }
  });
};
