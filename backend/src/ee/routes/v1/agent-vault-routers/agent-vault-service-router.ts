import { z } from "zod";

import { TAgentVaultCredentialSummary } from "@app/ee/services/agent-vault-access-bundle/agent-vault-access-bundle-types";
import { AgentVaultGrantResource } from "@app/ee/services/agent-vault-grant/agent-vault-grant-types";
import {
  AgentVaultCredentialType,
  AgentVaultOauthStatus,
  AgentVaultVariableReferenceField
} from "@app/ee/services/agent-vault/agent-vault-enums";
import { parseHostPatterns } from "@app/ee/services/agent-vault/agent-vault-host-pattern-fns";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { AGENT_VAULT } from "@app/lib/api-docs";
import { AGENT_VAULT_GITHUB } from "@app/lib/api-docs/agent-vault-github";
import { ApiDocsTags } from "@app/lib/api-docs/constants";
import { AuthMode } from "@app/lib/auth/actor-types";
import { pick } from "@app/lib/fn";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { emitAgentVaultTelemetry } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { registerAgentVaultGrantEndpoints } from "./agent-vault-grant-endpoints";
import {
  actorContext,
  recordServiceOauthConnected,
  resolveRequestedProjectId,
  serviceTransformationNamesOf,
  serviceTypeReportFieldsOf
} from "./agent-vault-router-fns";
import {
  AGENT_VAULT_MAX_BUNDLES_PER_SERVICE_CREATE,
  AgentVaultCreateServiceBodySchema,
  AgentVaultListMcpToolsBodySchema,
  agentVaultListQuery,
  AgentVaultPersonalValueInputSchema,
  AgentVaultPersonalValuesSchema,
  AgentVaultListedProjectServiceSchema,
  AgentVaultProjectIdSchema,
  AgentVaultProjectServiceSchema,
  AgentVaultServiceOauthCompleteSchema,
  AgentVaultServiceOauthSignInBodySchema,
  AgentVaultServiceOauthSignInStartSchema,
  AgentVaultUpdateServiceBodySchema
} from "./agent-vault-schemas";

const ServiceIdParamsSchema = z.object({
  serviceId: z.string().uuid().describe(AGENT_VAULT.SERVICE.serviceId)
});

// Copied into the audit metadata as they are. The other fields are derived or reduced to names, so they stay explicit.
const SERVICE_RULE_AUDIT_FIELDS: ("allowedMethods" | "allowedPathPrefixes" | "allowedTools" | "responseMasking")[] = [
  "allowedMethods",
  "allowedPathPrefixes",
  "allowedTools",
  "responseMasking"
];

const variableKeysOf = (service: { variableReferences?: { key: string }[] }) => [
  ...new Set((service.variableReferences ?? []).map((reference) => reference.key))
];

// What an audit event says about an OAuth credential: the variable whose sign-in it sends, or the issuer and scopes of
// the service's own, or where its sign-in goes while it isn't signed in. An OAuth variable's issuer and scopes are
// recorded on the variable's events instead.
const oauthAuditFieldsOf = (credential: TAgentVaultCredentialSummary) => {
  if (credential.type !== AgentVaultCredentialType.OAuth) return {};
  if (credential.source === "variable") {
    return credential.variable ? { oauthVariable: { id: credential.variable.id, key: credential.variable.key } } : {};
  }
  if (credential.source === "service" && credential.status === AgentVaultOauthStatus.NotConnected) {
    return {
      oauthServerUrl: credential.settings?.serverUrl ?? undefined,
      oauthTokenEndpoint: credential.settings?.tokenEndpoint ?? undefined,
      oauthScopes: credential.settings?.scopes
    };
  }
  return { oauthIssuer: credential.issuer, oauthScopes: credential.grantedScopes };
};

const hookChangeKindOf = ({ previous, current }: { previous: unknown; current: unknown }) => {
  if (!previous) return "set" as const;
  return current ? ("updated" as const) : ("removed" as const);
};

// A project's services, which access bundles hold through links, like skills. Personal values hang off the service,
// since a member sets them once however many bundles give them the service.
export const registerAgentVaultServiceRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/github-installations/:connectionId",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "describeAgentVaultGitHubInstallation",
      tags: [ApiDocsTags.AgentVaultServices],
      params: z.object({ connectionId: z.string().uuid().toLowerCase().describe(AGENT_VAULT_GITHUB.connectionId) }),
      querystring: z.object({ projectId: AgentVaultProjectIdSchema }),
      response: {
        200: z.object({
          installation: z
            .object({
              account: z
                .object({
                  id: z.number().describe(AGENT_VAULT_GITHUB.accountId),
                  login: z.string().describe(AGENT_VAULT_GITHUB.accountLogin),
                  type: z.literal("User").describe(AGENT_VAULT_GITHUB.accountType)
                })
                .describe(AGENT_VAULT_GITHUB.account),
              permissions: z.record(z.string()).describe(AGENT_VAULT_GITHUB.installationPermissions),
              repositorySelection: z.enum(["selected", "all"]).describe(AGENT_VAULT_GITHUB.repositorySelection),
              repositories: z
                .array(
                  z
                    .object({
                      id: z.number().describe(AGENT_VAULT_GITHUB.repositoryId),
                      fullName: z.string().describe(AGENT_VAULT_GITHUB.repositoryFullName)
                    })
                    .describe(AGENT_VAULT_GITHUB.repository)
                )
                .describe(AGENT_VAULT_GITHUB.installationRepositories)
            })
            .describe(AGENT_VAULT_GITHUB.installation)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => ({
      installation: await server.services.agentVaultAccessBundle.describeGitHubInstallation({
        projectId: await resolveRequestedProjectId(req, req.query.projectId, "query"),
        ctx: actorContext(req),
        connectionId: req.params.connectionId
      })
    })
  });

  server.route({
    method: "GET",
    url: "/",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "listAgentVaultServices",
      description:
        "List the services in an Agent Vault project and the access bundles each is in. A member sees only the services granted to them, directly or through an access bundle.",
      tags: [ApiDocsTags.AgentVaultServices],
      querystring: z
        .object({
          projectId: AgentVaultProjectIdSchema,
          requiresSetup: z
            .enum(["true", "false"])
            .transform((value) => value === "true")
            .optional()
            .describe(AGENT_VAULT.SERVICE.requiresSetup),
          // Only true: false would read like "only the ones I reach as an admin", which the list doesn't do.
          granted: z
            .literal("true")
            .transform(() => true)
            .optional()
            .describe(AGENT_VAULT.SERVICE.granted),
          onBehalfOfUserId: z.string().uuid().optional().describe(AGENT_VAULT.SERVICE.onBehalfOfUserId),
          onBehalfOfUserEmail: z
            .string()
            .trim()
            .toLowerCase()
            .email()
            .max(255)
            .optional()
            .describe(AGENT_VAULT.SERVICE.onBehalfOfUserEmail),
          orderBy: z.enum(["name", "type", "createdAt"]).default("name").describe(AGENT_VAULT.SERVICE.orderBy),
          orderDirection: z.enum(["asc", "desc"]).default("asc").describe(AGENT_VAULT.SERVICE.orderDirection),
          ...agentVaultListQuery(AGENT_VAULT.SERVICE)
        })
        .refine((query) => !(query.onBehalfOfUserId && query.onBehalfOfUserEmail), {
          message: "Name the user by onBehalfOfUserId or by onBehalfOfUserEmail, not both"
        })
        .refine((query) => query.granted === undefined || !(query.onBehalfOfUserId || query.onBehalfOfUserEmail), {
          message:
            "granted filters your own services, so it can't be combined with onBehalfOfUserId or onBehalfOfUserEmail"
        }),
      response: {
        200: z.object({
          services: AgentVaultListedProjectServiceSchema.array(),
          totalCount: z.number().describe(AGENT_VAULT.SERVICE.totalCount)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { projectId: requestedProjectId, onBehalfOfUserId, onBehalfOfUserEmail, ...query } = req.query;
      const projectId = await resolveRequestedProjectId(req, requestedProjectId, "query");
      return server.services.agentVaultAccessBundle.listServices({
        projectId,
        ctx: actorContext(req),
        ...query,
        onBehalfOf:
          onBehalfOfUserId || onBehalfOfUserEmail
            ? { userId: onBehalfOfUserId, userEmail: onBehalfOfUserEmail }
            : undefined
      });
    }
  });

  server.route({
    method: "GET",
    url: "/:serviceId",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "getAgentVaultService",
      description:
        "Get a service in an Agent Vault project and the access bundles it is in. A member can get only a service granted to them, directly or through an access bundle.",
      tags: [ApiDocsTags.AgentVaultServices],
      params: ServiceIdParamsSchema,
      response: { 200: z.object({ service: AgentVaultProjectServiceSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromService(
        actorContext(req),
        req.params.serviceId
      );
      return server.services.agentVaultAccessBundle.getService({
        projectId,
        ctx: actorContext(req),
        serviceId: req.params.serviceId
      });
    }
  });

  server.route({
    method: "POST",
    url: "/",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "createAgentVaultService",
      description:
        "Create a service in an Agent Vault project. Send accessBundleIds to add it to those access bundles in the same request.",
      tags: [ApiDocsTags.AgentVaultServices],
      body: AgentVaultCreateServiceBodySchema.and(
        z.object({
          projectId: AgentVaultProjectIdSchema,
          accessBundleIds: z
            .string()
            .uuid()
            .array()
            .max(AGENT_VAULT_MAX_BUNDLES_PER_SERVICE_CREATE)
            .optional()
            .describe(AGENT_VAULT.SERVICE.createAccessBundleIds)
        })
      ),
      response: {
        200: z.object({ service: AgentVaultProjectServiceSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { projectId: requestedProjectId, ...body } = req.body;
      const projectId = await resolveRequestedProjectId(req, requestedProjectId, "body");
      const { service } = await server.services.agentVaultAccessBundle.createService({
        ...body,
        projectId,
        ctx: actorContext(req)
      });
      const serviceTypeFields = serviceTypeReportFieldsOf(service);
      const transformationNames = serviceTransformationNamesOf(service);

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_SERVICE_CREATE,
          metadata: {
            accessBundles: service.accessBundles.map(({ id, name }) => ({ id, name })),
            serviceId: service.id,
            name: service.name,
            description: service.description,
            serviceType: service.type,
            ...serviceTypeFields,
            credentialType: service.credential.type,
            headerName:
              service.credential.type === AgentVaultCredentialType.Bearer ? service.credential.headerName : undefined,
            headerPrefix:
              service.credential.type === AgentVaultCredentialType.Bearer ? service.credential.headerPrefix : undefined,
            ...oauthAuditFieldsOf(service.credential),
            memberProvidedFields:
              service.credential.type === AgentVaultCredentialType.Passthrough ||
              service.credential.type === AgentVaultCredentialType.SshKey ||
              service.credential.type === AgentVaultCredentialType.GitHubApp
                ? undefined
                : service.credential.memberProvidedFields,
            ...transformationNames,
            variableKeys: variableKeysOf(service),
            ...(service.hook ? { hook: service.hook } : {})
          }
        }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: PostHogEventTypes.AgentVaultServiceCreated,
        properties: {
          serviceId: service.id,
          accessBundleCount: service.accessBundles.length,
          serviceType: service.type,
          credentialType: service.credential.type,
          hostPatternCount: serviceTypeFields.hostPattern
            ? parseHostPatterns(serviceTypeFields.hostPattern).patterns.length
            : 0,
          allowedMethodCount: serviceTypeFields.allowedMethods?.length ?? 0,
          allowedPathPrefixCount: serviceTypeFields.allowedPathPrefixes?.length ?? 0,
          allowedToolCount: serviceTypeFields.allowedTools?.length ?? 0,
          customHeaderCount: transformationNames.customHeaderNames.length,
          substitutionCount: transformationNames.substitutionPlaceholders.length,
          variableReferenceCount: service.variableReferences.length
        }
      });

      return { service };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:serviceId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "updateAgentVaultService",
      description:
        "Update a service in an Agent Vault project. Every access bundle the service is in uses the change on the proxy's next poll.",
      tags: [ApiDocsTags.AgentVaultServices],
      params: ServiceIdParamsSchema,
      body: AgentVaultUpdateServiceBodySchema,
      response: {
        200: z.object({ service: AgentVaultProjectServiceSchema })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromService(
        actorContext(req),
        req.params.serviceId
      );
      const { service, update, credentialReplaced, personalValuesCleared } =
        await server.services.agentVaultAccessBundle.updateService({
          projectId,
          ctx: actorContext(req),
          serviceId: req.params.serviceId,
          ...req.body
        });
      const sentOauth = req.body.credential?.type === AgentVaultCredentialType.OAuth;
      const serviceTypeFields = serviceTypeReportFieldsOf(service);
      const transformationNames = serviceTransformationNamesOf(service);

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_SERVICE_UPDATE,
          // Every field comes off the body, so an absent one means the PATCH did not touch it.
          metadata: {
            serviceId: service.id,
            serviceName: service.name,
            name: req.body.name,
            description: req.body.description,
            serviceType: service.type,
            serverUrl: update.serverUrl,
            transport: update.transport,
            host: update.host,
            port: update.port,
            nativePort: update.nativePort,
            database: update.database,
            tlsEnabled: update.tlsEnabled,
            tlsVerify: update.tlsVerify,
            tlsCaChanged: update.tlsCaChanged,
            // Derived from the server URL for an MCP service, so it is reported whenever that changed.
            hostPattern: update.hostPattern ?? (update.serverUrl ? serviceTypeFields.hostPattern : undefined),
            credentialType: req.body.credential?.type,
            headerName:
              req.body.credential?.type === AgentVaultCredentialType.Bearer
                ? req.body.credential.headerName
                : undefined,
            headerPrefix:
              req.body.credential?.type === AgentVaultCredentialType.Bearer
                ? req.body.credential.headerPrefix
                : undefined,
            ...(sentOauth ? oauthAuditFieldsOf(service.credential) : {}),
            ...pick(update, SERVICE_RULE_AUDIT_FIELDS),
            // The setting after the update, present whenever the update touched the credential.
            memberProvidedFields:
              req.body.credential &&
              service.credential.type !== AgentVaultCredentialType.Passthrough &&
              service.credential.type !== AgentVaultCredentialType.SshKey &&
              service.credential.type !== AgentVaultCredentialType.GitHubApp
                ? service.credential.memberProvidedFields
                : undefined,
            customHeaderNames: update.customHeaders?.map((header) => header.name),
            // A row omitting a value keeps the stored secret, so sending one is what marks a rotation.
            // Without this a rotation and a no-op save write the same row.
            customHeadersReplaced: update.customHeaders
              ?.filter((header) => header.value !== undefined)
              .map((header) => header.name),
            substitutionPlaceholders: update.substitutions?.map((substitution) => substitution.placeholder),
            substitutionsReplaced: update.substitutions
              ?.filter((substitution) => substitution.value !== undefined)
              .map((substitution) => substitution.placeholder),
            credentialReplaced,
            personalValuesCleared,
            variableKeys:
              req.body.credential || update.customHeaders || update.substitutions ? variableKeysOf(service) : undefined,
            ...(update.hookChange && {
              hookChanged: hookChangeKindOf(update.hookChange),
              hook: update.hookChange.current,
              previousHook: update.hookChange.previous
            })
          }
        }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: PostHogEventTypes.AgentVaultServiceUpdated,
        properties: {
          serviceId: service.id,
          serviceType: service.type,
          credentialType: service.credential.type,
          hostPatternCount: serviceTypeFields.hostPattern
            ? parseHostPatterns(serviceTypeFields.hostPattern).patterns.length
            : 0,
          allowedMethodCount: serviceTypeFields.allowedMethods?.length ?? 0,
          allowedPathPrefixCount: serviceTypeFields.allowedPathPrefixes?.length ?? 0,
          allowedToolCount: serviceTypeFields.allowedTools?.length ?? 0,
          customHeaderCount: transformationNames.customHeaderNames.length,
          substitutionCount: transformationNames.substitutionPlaceholders.length,
          variableReferenceCount: service.variableReferences.length
        }
      });

      return { service };
    }
  });

  // A sign-in link for a saved service's own OAuth, for a user of the caller's own app who never sees Infisical. The
  // provider redirects them to the service's redirectUri (or Infisical's callback page), and the callback completes it
  // below.
  server.route({
    method: "POST",
    url: "/:serviceId/authorizations",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "createAgentVaultServiceAuthorization",
      description:
        "Start a sign-in for a service that signs in to OAuth itself, and get the link to send the user to. The link works for 10 minutes, and only the caller who made it can complete it. When the service needs more OAuth settings first, `authorization` is null and the response says which.",
      tags: [ApiDocsTags.AgentVaultServices],
      params: ServiceIdParamsSchema,
      // A POST with no body reaches here as null, not undefined, so optional() alone would refuse it.
      body: AgentVaultServiceOauthSignInBodySchema.nullish(),
      response: { 200: AgentVaultServiceOauthSignInStartSchema }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromService(
        actorContext(req),
        req.params.serviceId
      );
      return server.services.agentVaultOauth.startServiceAuthorization({
        projectId,
        ctx: actorContext(req),
        serviceId: req.params.serviceId,
        ...(req.body ?? {})
      });
    }
  });

  // An action sub-resource rather than a PATCH of the service: completing exchanges a one-time code with the provider,
  // and the caller's callback only knows what the redirect carried. The state names the sign-in.
  server.route({
    method: "POST",
    url: "/:serviceId/authorizations/complete",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "completeAgentVaultServiceAuthorization",
      description:
        "Finish a service's OAuth sign-in with what the provider's redirect carried, and store its tokens on the service. Only the caller who started the sign-in can finish it. Completing one that already finished returns the service again. A provider refusal or a mismatch is a 400 with the reason, a missing or expired sign-in a 404, and a sign-in being completed, or for OAuth settings changed since it started, a 409.",
      tags: [ApiDocsTags.AgentVaultServices],
      params: ServiceIdParamsSchema,
      body: AgentVaultServiceOauthCompleteSchema,
      response: { 200: z.object({ service: AgentVaultProjectServiceSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromService(
        actorContext(req),
        req.params.serviceId
      );
      const { serviceConnected } = await server.services.agentVaultOauth.completeServiceAuthorization({
        projectId,
        ctx: actorContext(req),
        serviceId: req.params.serviceId,
        ...req.body
      });
      if (serviceConnected) await recordServiceOauthConnected(req, projectId, serviceConnected);

      return server.services.agentVaultAccessBundle.getService({
        projectId,
        ctx: actorContext(req),
        serviceId: req.params.serviceId
      });
    }
  });

  // An action route rather than a GET on the service: on create there is no service yet, and the body carries a
  // credential, which can't go in a query string.
  server.route({
    method: "POST",
    url: "/mcp-tools/list",
    config: { rateLimit: writeLimit },
    schema: {
      hide: true,
      operationId: "listAgentVaultMcpTools",
      description: "List the tools an MCP server offers, to choose which ones a service allows",
      tags: [ApiDocsTags.AgentVaultServices],
      body: AgentVaultListMcpToolsBodySchema.extend({ projectId: AgentVaultProjectIdSchema }),
      response: {
        200: z.object({
          tools: z
            .object({
              name: z.string().describe(AGENT_VAULT.SERVICE.mcpToolName),
              description: z.string().nullable().describe(AGENT_VAULT.SERVICE.mcpToolDescription)
            })
            .array()
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { projectId: requestedProjectId, ...body } = req.body;
      const projectId = await resolveRequestedProjectId(req, requestedProjectId, "body");
      return server.services.agentVaultAccessBundle.listMcpTools({
        ...body,
        projectId,
        ctx: actorContext(req)
      });
    }
  });

  server.route({
    method: "DELETE",
    url: "/:serviceId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "deleteAgentVaultService",
      description:
        "Delete a service from an Agent Vault project. It leaves every access bundle it was in, its direct grants are revoked, and members' personal values for it are deleted.",
      tags: [ApiDocsTags.AgentVaultServices],
      params: ServiceIdParamsSchema,
      response: { 200: z.object({ service: AgentVaultProjectServiceSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromService(
        actorContext(req),
        req.params.serviceId
      );
      const { service } = await server.services.agentVaultAccessBundle.deleteService({
        projectId,
        ctx: actorContext(req),
        serviceId: req.params.serviceId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_SERVICE_DELETE,
          metadata: {
            serviceId: service.id,
            name: service.name,
            accessBundles: service.accessBundles.map(({ id, name }) => ({ id, name }))
          }
        }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: PostHogEventTypes.AgentVaultServiceDeleted,
        properties: { serviceId: service.id }
      });

      return { service };
    }
  });

  // The caller's own values for a service that leaves some fields to each member. Always the caller's: nobody, an
  // admin included, can name or read another's, and a stored value never comes back. Read them with the bundle.
  server.route({
    method: "PATCH",
    url: "/:serviceId/personal-values",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "setAgentVaultServicePersonalValues",
      description:
        "Set your personal values for a service. A field you send replaces what you saved for it, and a field you leave out keeps its saved value. Every field the service leaves to its members must be set once the update is applied.",
      tags: [ApiDocsTags.AgentVaultServices],
      params: ServiceIdParamsSchema,
      body: z.object({
        values: AgentVaultPersonalValueInputSchema.array().min(1).max(2).describe(AGENT_VAULT.PERSONAL_VALUE.values),
        credentialType: z
          .nativeEnum(AgentVaultCredentialType)
          .optional()
          .describe(AGENT_VAULT.PERSONAL_VALUE.credentialType)
      }),
      response: { 200: z.object({ personalValues: AgentVaultPersonalValuesSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromService(
        actorContext(req),
        req.params.serviceId
      );
      const { personalValues } = await server.services.agentVaultPersonalValue.setPersonalValues({
        projectId,
        ctx: actorContext(req),
        serviceId: req.params.serviceId,
        values: req.body.values,
        credentialType: req.body.credentialType
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_PERSONAL_VALUES_SET,
          metadata: {
            serviceId: personalValues.serviceId,
            serviceName: personalValues.serviceName,
            credentialType: personalValues.credentialType,
            fields: req.body.values.map((value) => value.field),
            variableKeys: [
              ...new Set(
                personalValues.fields
                  .filter((field) => req.body.values.some((value) => value.field === field.field))
                  .flatMap((field) => field.variableReferences.map((reference) => reference.key))
              )
            ]
          }
        }
      });

      return { personalValues: { isConfigured: personalValues.isConfigured, fields: personalValues.fields } };
    }
  });

  // Saves a member's completed OAuth sign-in as their connection to a service that leaves sign-in to members. Hidden
  // like the authorization routes, since only the UI's browser sign-in can produce one.
  server.route({
    method: "POST",
    url: "/:serviceId/personal-values/oauth-connection",
    config: { rateLimit: writeLimit },
    schema: {
      hide: true,
      operationId: "connectAgentVaultServicePersonalOauth",
      tags: [ApiDocsTags.AgentVaultServices],
      params: ServiceIdParamsSchema,
      body: z.object({
        authorizationId: z.string().uuid().describe(AGENT_VAULT.OAUTH.authorizationId),
        credentialType: z
          .nativeEnum(AgentVaultCredentialType)
          .optional()
          .describe(AGENT_VAULT.PERSONAL_VALUE.credentialType)
      }),
      response: { 200: z.object({ personalValues: AgentVaultPersonalValuesSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromService(
        actorContext(req),
        req.params.serviceId
      );
      const { personalValues } = await server.services.agentVaultPersonalValue.connectOauth({
        projectId,
        ctx: actorContext(req),
        serviceId: req.params.serviceId,
        authorizationId: req.body.authorizationId,
        credentialType: req.body.credentialType
      });
      const oauthConnection = personalValues.fields.find((field) => field.oauth)?.oauth;

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_PERSONAL_VALUES_SET,
          metadata: {
            serviceId: personalValues.serviceId,
            serviceName: personalValues.serviceName,
            credentialType: personalValues.credentialType,
            fields: [AgentVaultVariableReferenceField.CredentialValue],
            variableKeys: [],
            ...(oauthConnection
              ? { oauthIssuer: oauthConnection.issuer, oauthScopes: oauthConnection.grantedScopes }
              : {})
          }
        }
      });

      return {
        personalValues: {
          isConfigured: personalValues.isConfigured,
          fields: personalValues.fields
        }
      };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:serviceId/personal-values",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "deleteAgentVaultServicePersonalValues",
      description:
        "Delete your personal values for a service. Until you set them again, the proxy refuses that service's requests from your sessions.",
      tags: [ApiDocsTags.AgentVaultServices],
      params: ServiceIdParamsSchema,
      response: { 200: z.object({ personalValues: AgentVaultPersonalValuesSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromService(
        actorContext(req),
        req.params.serviceId
      );
      const { personalValues } = await server.services.agentVaultPersonalValue.deletePersonalValues({
        projectId,
        ctx: actorContext(req),
        serviceId: req.params.serviceId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_PERSONAL_VALUES_DELETE,
          metadata: {
            serviceId: personalValues.serviceId,
            serviceName: personalValues.serviceName,
            credentialType: personalValues.credentialType
          }
        }
      });

      return {
        personalValues: {
          isConfigured: personalValues.isConfigured,
          fields: personalValues.fields
        }
      };
    }
  });

  registerAgentVaultGrantEndpoints(server, AgentVaultGrantResource.Service);
};
