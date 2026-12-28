import { z } from "zod";

import { AgentVaultSessionLlmUsageViewSchema } from "@app/ee/services/agent-vault-llm-usage/agent-vault-llm-usage-schemas";
import {
  agentVaultSessionLabelSchema,
  agentVaultSessionLabelUpdateSchema,
  agentVaultSessionMetadataFilterSchema,
  agentVaultSessionMetadataSchema,
  describeSessionForAudit
} from "@app/ee/services/agent-vault-session/agent-vault-session-fns";
import {
  AGENT_VAULT_SESSION_MAX_TTL_MS,
  AGENT_VAULT_SESSION_TTL_NEVER
} from "@app/ee/services/agent-vault-session/agent-vault-session-service";
import { AGENT_VAULT_SKILL_UPLOAD_BODY_LIMIT } from "@app/ee/services/agent-vault-skill/agent-vault-skill-fns";
import {
  AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE,
  AGENT_VAULT_NO_CONTROL_CHARS_RE
} from "@app/ee/services/agent-vault/agent-vault-credential-schemas";
import {
  AgentVaultCredentialType,
  AgentVaultSessionScope,
  AgentVaultSessionSource,
  AgentVaultSessionStatus
} from "@app/ee/services/agent-vault/agent-vault-enums";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { AGENT_VAULT } from "@app/lib/api-docs";
import { AGENT_VAULT_GITHUB } from "@app/lib/api-docs/agent-vault-github";
import { ApiDocsTags } from "@app/lib/api-docs/constants";
import { AuthMode } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";
import { ms } from "@app/lib/ms";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { slugSchema } from "@app/server/lib/schemas";
import { emitAgentVaultTelemetry } from "@app/server/lib/telemetry";
import { isUserSessionAuth } from "@app/server/plugins/auth/inject-identity";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import {
  actorContext,
  resolveRequestedProjectId,
  serviceTransformationNamesOf,
  serviceTypeReportFieldsOf
} from "./agent-vault-router-fns";
import {
  AgentVaultProjectIdSchema,
  AgentVaultSessionActorSchema,
  AgentVaultSessionOnBehalfOfSchema,
  AgentVaultSessionServiceSchema,
  AgentVaultSessionServicesInputSchema,
  AgentVaultSessionSkillSchema,
  AgentVaultSessionSkillsInputSchema
} from "./agent-vault-schemas";

const SessionAccessBundleSchema = z.object({
  id: z.string().uuid().nullable(),
  name: z.string()
});

const AgentVaultSessionClientSchema = z.object({
  id: z.string(),
  name: z.string(),
  host: z.string().nullable(),
  key: z.string().nullable()
});

const SessionMetadataReadSchema = z.record(z.string(), z.string()).describe(AGENT_VAULT.SESSION.metadataRead);

const SessionSchema = z.object({
  id: z.string().uuid().describe(AGENT_VAULT.SESSION.sessionId),
  label: z.string().nullable().describe(AGENT_VAULT.SESSION.label),
  metadata: SessionMetadataReadSchema,
  actor: AgentVaultSessionActorSchema,
  onBehalfOf: AgentVaultSessionOnBehalfOfSchema.nullable().describe(AGENT_VAULT.SESSION.onBehalfOfSession),
  source: z.nativeEnum(AgentVaultSessionSource).describe(AGENT_VAULT.SESSION.source),
  client: AgentVaultSessionClientSchema.nullable().describe(AGENT_VAULT.SESSION.client),
  status: z.nativeEnum(AgentVaultSessionStatus),
  expiresAt: z.date().nullable().describe(AGENT_VAULT.SESSION.expiresAt),
  revokedAt: z.date().nullable(),
  github: z
    .object({
      repositories: z.array(z.string()).describe(AGENT_VAULT_GITHUB.sessionRepositories),
      permissions: z
        .object({
          metadata: z.literal("read").describe(AGENT_VAULT_GITHUB.metadata),
          contents: z.enum(["read", "write"]).describe(AGENT_VAULT_GITHUB.contents)
        })
        .describe(AGENT_VAULT_GITHUB.permissions),
      providerExpiresAt: z.date().nullable().describe(AGENT_VAULT_GITHUB.providerExpiresAt),
      tokenRevokedAt: z.date().nullable().describe(AGENT_VAULT_GITHUB.tokenRevokedAt),
      lastRevokeFailureAt: z.date().nullable().describe(AGENT_VAULT_GITHUB.lastRevokeFailureAt)
    })
    .optional()
    .describe(AGENT_VAULT_GITHUB.session),
  createdAt: z.date()
});

const SessionServicesSchema = AgentVaultSessionServiceSchema.array().describe(AGENT_VAULT.SESSION.servicesRead);

const SessionSkillsSchema = AgentVaultSessionSkillSchema.array().describe(AGENT_VAULT.SESSION.skillsRead);

const SessionStatsSchema = z.object({
  requests: z.number().describe(AGENT_VAULT.SESSION.statsRequests),
  brokered: z.number().nullable().describe(AGENT_VAULT.SESSION.statsBrokered)
});

const SessionWithAccessBundleSchema = SessionSchema.extend({
  accessBundle: SessionAccessBundleSchema.nullable().describe(AGENT_VAULT.SESSION.accessBundleRead),
  services: SessionServicesSchema,
  skills: SessionSkillsSchema,
  stats: SessionStatsSchema.nullable().describe(AGENT_VAULT.SESSION.stats),
  llmUsage: AgentVaultSessionLlmUsageViewSchema.nullable()
});

// CLI 0.43.132+ and the Python SDK send the list form. Keep until 2027-01-04, then remove.
// Done in a preprocess so the API reference only shows accessBundle.
const mapLegacyAccessBundles = (body: unknown) => {
  if (!body || typeof body !== "object" || !("accessBundles" in body)) return body;
  const { accessBundles, ...rest } = body as { accessBundles: unknown } & Record<string, unknown>;
  if ("accessBundle" in rest) {
    throw new BadRequestError({ message: "Send the access bundle as accessBundle only, not accessBundles as well" });
  }
  if (!Array.isArray(accessBundles) || accessBundles.length > 1) {
    throw new BadRequestError({ message: "A session carries one access bundle. Send its name as accessBundle." });
  }
  return accessBundles.length ? { ...rest, accessBundle: accessBundles[0] as unknown } : rest;
};

// Whole-body examples, so the docs show a usual session rather than one generated from every optional field. The create
// example lists two services and a skill by name with no access bundle; the read examples carry an access bundle and no
// services or skills of their own, which responses always carry, so they show them empty.
const EXAMPLE_PROJECT_ID = "5f2c8a7e-1b3d-4e6f-9a0c-8d7b6e5f4a3c";

const EXAMPLE_ACCESS_BUNDLE = { id: "3c90c3cc-0d44-4b50-8888-8dd25736052a", name: "prod-deploy" };

const EXAMPLE_SESSION = {
  id: "d1f0b5a2-6c3e-4f8a-9b7d-2e4c6a8f0b13",
  label: "Nightly deploy",
  metadata: { runId: "8812", slackChannel: "#deploys" },
  actor: { type: "machineIdentity", id: "7b1e4f2a-9c3d-4a6b-8e5f-1d2c3b4a5e6f", name: "deploy-bot" },
  onBehalfOf: null,
  source: "token",
  client: null,
  status: "active",
  expiresAt: "2026-11-01T02:00:00.000Z",
  revokedAt: null,
  createdAt: "2026-10-31T18:00:00.000Z",
  accessBundle: EXAMPLE_ACCESS_BUNDLE,
  services: [],
  skills: [],
  stats: { requests: 1284, brokered: 1102 },
  llmUsage: {
    estimatedCostUsd: 1.8423,
    requests: 214,
    inputTokens: 182400,
    outputTokens: 61250,
    cacheReadInputTokens: 2310000,
    cacheWriteInputTokens: 96000,
    unpricedRequests: 0,
    unknownRequests: 2,
    models: [
      {
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        requests: 212,
        inputTokens: 182400,
        outputTokens: 61250,
        cacheReadInputTokens: 2310000,
        cacheWriteInputTokens: 96000,
        webSearchRequests: 0,
        estimatedCostUsd: 1.8423,
        unpricedRequests: 0,
        calls: 212,
        unpricedCalls: 0
      }
    ],
    unknown: [{ provider: "openai", reason: "stream_without_usage", requests: 2 }]
  }
};

// What a session that lists services by name reads back, matching the create example's request.
const EXAMPLE_SERVICES = [
  {
    id: "8a6d2f4e-3b1c-4d5e-9f7a-0b2c4d6e8f1a",
    name: "github",
    type: "http",
    description: "GitHub REST API",
    hostPattern: "api.github.com",
    isInline: false
  },
  {
    id: "4e2b7c9d-1a3f-4b6e-8d0c-5f7a9b1c3e2d",
    name: "linear",
    type: "mcp",
    description: "Linear MCP server",
    hostPattern: "mcp.linear.app",
    isInline: false
  }
];

// What a session that lists a skill by name reads back, matching the create example's request.
const EXAMPLE_SKILLS = [
  {
    id: "6f1c3a9e-2d4b-4c7a-8e1f-9b3d5a7c0e24",
    name: "code-review",
    description: "Review a pull request against the team's checklist.",
    isInline: false
  }
];

const docsExample = (example: unknown) => JSON.stringify({ example });

export const registerAgentVaultSessionRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "listAgentVaultSessions",
      description: "List Agent Vault sessions, with active sessions first and the newest first within each group",
      tags: [ApiDocsTags.AgentVaultSessions],
      querystring: z.object({
        projectId: AgentVaultProjectIdSchema,
        scope: z
          .nativeEnum(AgentVaultSessionScope)
          .default(AgentVaultSessionScope.Mine)
          .describe(AGENT_VAULT.SESSION.scope),
        status: z
          .string()
          .trim()
          .max(64)
          .optional()
          .transform((val) => (val ? [...new Set(val.split(",").map((status) => status.trim()))] : undefined))
          .pipe(z.nativeEnum(AgentVaultSessionStatus).array().optional())
          .describe(AGENT_VAULT.SESSION.status),
        source: z
          .string()
          .trim()
          .max(32)
          .optional()
          .transform((val) => (val ? [...new Set(val.split(",").map((source) => source.trim()))] : undefined))
          .pipe(z.nativeEnum(AgentVaultSessionSource).array().optional())
          .describe(AGENT_VAULT.SESSION.sourceFilter),
        search: z
          .string()
          .trim()
          .max(255)
          .regex(AGENT_VAULT_NO_CONTROL_CHARS_RE, AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE)
          .optional()
          .describe(AGENT_VAULT.SESSION.search),
        metadata: agentVaultSessionMetadataFilterSchema.optional().describe(AGENT_VAULT.SESSION.metadataFilter),
        limit: z.coerce.number().int().min(1).max(100).default(20).describe(AGENT_VAULT.SESSION.limit),
        offset: z.coerce.number().int().min(0).default(0).describe(AGENT_VAULT.SESSION.offset)
      }),
      response: {
        200: z
          .object({
            sessions: SessionWithAccessBundleSchema.array(),
            totalCount: z.number()
          })
          .describe(docsExample({ sessions: [EXAMPLE_SESSION], totalCount: 1 }))
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const { projectId: requestedProjectId, status, source, metadata, ...query } = req.query;
      const projectId = await resolveRequestedProjectId(req, requestedProjectId, "query");
      return server.services.agentVaultSession.listSessions({
        projectId,
        ctx: actorContext(req),
        statuses: status,
        sources: source,
        metadataFilter: metadata,
        ...query
      });
    }
  });

  server.route({
    method: "GET",
    url: "/:sessionId",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "getAgentVaultSession",
      description: "Gets an Agent Vault session.",
      tags: [ApiDocsTags.AgentVaultSessions],
      params: z.object({ sessionId: z.string().uuid().describe(AGENT_VAULT.SESSION.sessionId) }),
      response: {
        200: z.object({ session: SessionWithAccessBundleSchema }).describe(docsExample({ session: EXAMPLE_SESSION }))
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromSession(
        actorContext(req),
        req.params.sessionId
      );
      return server.services.agentVaultSession.getSessionById({
        projectId,
        sessionId: req.params.sessionId,
        ctx: actorContext(req)
      });
    }
  });

  server.route({
    method: "POST",
    url: "/",
    // Skills sent with the session carry their files, so the body may be as large as a skill upload's.
    config: { rateLimit: writeLimit },
    bodyLimit: AGENT_VAULT_SKILL_UPLOAD_BODY_LIMIT,
    schema: {
      hide: false,
      operationId: "createAgentVaultSession",
      description:
        "Create an Agent Vault session with an access bundle you can reach, the project's services and skills you can reach, listed one by one, services (Agent Vault admins) and skills of its own, or any mix of them, for yourself or, as a machine identity with a delegation, on behalf of a user",
      tags: [ApiDocsTags.AgentVaultSessions],
      body: z.preprocess(
        mapLegacyAccessBundles,
        z
          .object({
            projectId: AgentVaultProjectIdSchema,
            accessBundle: slugSchema({ max: 64, field: "Access bundle" })
              .optional()
              .describe(AGENT_VAULT.SESSION.accessBundle),
            // Optional rather than defaulted, so the docs' request example leaves them out instead of showing empty lists.
            services: AgentVaultSessionServicesInputSchema.optional(),
            skills: AgentVaultSessionSkillsInputSchema.optional(),
            // Optional rather than defaulted: the default depends on whether the session is on a user's behalf.
            ttl: z
              .string()
              .trim()
              .optional()
              .superRefine((val, ctx) => {
                if (val === undefined) return;
                if (val === AGENT_VAULT_SESSION_TTL_NEVER) return;
                let parsed: number | undefined;
                try {
                  parsed = ms(val);
                } catch {
                  parsed = undefined;
                }
                if (typeof parsed !== "number" || Number.isNaN(parsed) || parsed < 60 * 1000) {
                  ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: "TTL must be a duration of at least 1 minute, such as 30m, 8h, 7d, or never"
                  });
                  return;
                }
                if (parsed > AGENT_VAULT_SESSION_MAX_TTL_MS) {
                  ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: "TTL must be at most 100 years. Use never for a session that doesn't expire"
                  });
                }
              })
              .describe(AGENT_VAULT.SESSION.ttl),
            onBehalfOf: z
              .object({
                userId: z.string().uuid().optional().describe(AGENT_VAULT.SESSION.onBehalfOfUserId),
                userEmail: z
                  .string()
                  .trim()
                  .toLowerCase()
                  .email()
                  .max(255)
                  .optional()
                  .describe(AGENT_VAULT.SESSION.onBehalfOfUserEmail)
              })
              .refine((val) => Boolean(val.userId) !== Boolean(val.userEmail), {
                message: "Name the user by userId or by userEmail, not both"
              })
              .optional()
              .describe(
                JSON.stringify({
                  description: AGENT_VAULT.SESSION.onBehalfOf,
                  example: { userEmail: "jsmith@example.com" }
                })
              ),
            label: agentVaultSessionLabelSchema.describe(AGENT_VAULT.SESSION.label),
            metadata: agentVaultSessionMetadataSchema.optional().describe(AGENT_VAULT.SESSION.metadata)
          })
          .describe(
            docsExample({
              projectId: EXAMPLE_PROJECT_ID,
              services: ["github", "linear"],
              skills: ["code-review"],
              ttl: "8h",
              label: EXAMPLE_SESSION.label,
              metadata: EXAMPLE_SESSION.metadata
            })
          )
      ),
      response: {
        200: z
          .object({
            session: z.object({
              id: z.string().uuid().describe(AGENT_VAULT.SESSION.sessionId),
              projectId: z.string().uuid().describe(AGENT_VAULT.projectId),
              label: z.string().nullable().describe(AGENT_VAULT.SESSION.label),
              metadata: SessionMetadataReadSchema,
              token: z.string().describe(AGENT_VAULT.SESSION.token),
              expiresAt: z.date().nullable().describe(AGENT_VAULT.SESSION.expiresAt),
              createdAt: z.date(),
              accessBundle: SessionAccessBundleSchema.nullable().describe(AGENT_VAULT.SESSION.accessBundleRead),
              services: SessionServicesSchema,
              skills: SessionSkillsSchema
            })
          })
          .describe(
            docsExample({
              session: {
                id: EXAMPLE_SESSION.id,
                projectId: EXAMPLE_PROJECT_ID,
                label: EXAMPLE_SESSION.label,
                metadata: EXAMPLE_SESSION.metadata,
                token: "agv_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
                expiresAt: EXAMPLE_SESSION.expiresAt,
                createdAt: EXAMPLE_SESSION.createdAt,
                accessBundle: null,
                services: EXAMPLE_SERVICES,
                skills: EXAMPLE_SKILLS
              }
            })
          )
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { projectId: requestedProjectId, ...body } = req.body;
      const projectId = await resolveRequestedProjectId(req, requestedProjectId, "body");
      // Snapshotted from the request, the way PAM's session create does it, so a deleted actor still names
      // the session it held. Nothing extra is queried for it.
      let actorEmail: string | null = null;
      let actorName = "";
      if (isUserSessionAuth(req.auth)) {
        actorEmail = req.auth.user.email ?? null;
        actorName = `${req.auth.user.firstName ?? ""} ${req.auth.user.lastName ?? ""}`.trim() || (actorEmail ?? "");
      } else if (req.auth.authMode === AuthMode.IDENTITY_ACCESS_TOKEN) {
        actorName = req.auth.identityName;
      }

      const { session, token, ttlSeconds, onBehalfOf } = await server.services.agentVaultSession.mintSession({
        actorName,
        actorEmail,
        projectId,
        ctx: actorContext(req),
        ...body
      });
      const inlineServiceCount = session.services.filter((service) => service.isInline).length;
      const inlineSkillCount = session.skills.filter((skill) => skill.isInline).length;

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_SESSION_MINT,
          metadata: {
            sessionId: session.id,
            label: session.label,
            ...(Object.keys(session.metadata).length > 0 && { metadata: session.metadata }),
            accessBundleId: session.accessBundle?.id ?? null,
            accessBundleName: session.accessBundle?.name ?? null,
            expiresAt: session.expiresAt?.toISOString() ?? null,
            ...(session.services.length > 0 && {
              services: session.services.map((service) => {
                if (!service.isInline) return { serviceId: service.id, name: service.name, isInline: false as const };
                const { allowedMethods, allowedPathPrefixes, ...typeFields } = serviceTypeReportFieldsOf(service);
                return {
                  serviceId: service.id,
                  name: service.name,
                  isInline: true as const,
                  description: service.description,
                  serviceType: service.type,
                  ...typeFields,
                  credentialType: service.credential.type,
                  headerName:
                    service.credential.type === AgentVaultCredentialType.Bearer
                      ? service.credential.headerName
                      : undefined,
                  ...(service.credential.type === AgentVaultCredentialType.OAuth &&
                    service.credential.variable && { oauthVariable: service.credential.variable }),
                  ...(service.credential.type === AgentVaultCredentialType.OAuth &&
                    service.credential.issuer && { oauthIssuer: service.credential.issuer }),
                  // Present on every service, null outside HTTP, as this event has always sent them.
                  allowedMethods: allowedMethods ?? null,
                  allowedPathPrefixes: allowedPathPrefixes ?? null,
                  ...serviceTransformationNamesOf(service),
                  ...(service.hook && { hook: service.hook })
                };
              })
            }),
            ...(session.skills.length > 0 && {
              skills: session.skills.map((skill) =>
                skill.isInline
                  ? {
                      skillId: skill.id,
                      name: skill.name,
                      isInline: true as const,
                      description: skill.description,
                      sha256: skill.sha256,
                      sizeBytes: skill.sizeBytes,
                      fileCount: skill.fileCount
                    }
                  : { skillId: skill.id, name: skill.name, isInline: false as const }
              )
            }),
            ...(onBehalfOf && {
              onBehalfOfUserId: onBehalfOf.userId,
              onBehalfOfUserName: onBehalfOf.username,
              ...(onBehalfOf.email && { onBehalfOfUserEmail: onBehalfOf.email })
            })
          }
        }
      });

      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: PostHogEventTypes.AgentVaultSessionCreated,
        properties: {
          sessionId: session.id,
          accessBundleId: session.accessBundle?.id ?? null,
          inlineServiceCount,
          namedServiceCount: session.services.length - inlineServiceCount,
          inlineSkillCount,
          namedSkillCount: session.skills.length - inlineSkillCount,
          metadataCount: Object.keys(session.metadata).length,
          ttlSeconds,
          isOnBehalfOfUser: Boolean(onBehalfOf),
          source: AgentVaultSessionSource.Token,
          clientKey: null
        }
      });

      return { session: { ...session, projectId, token } };
    }
  });

  server.route({
    method: "PATCH",
    url: "/:sessionId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "updateAgentVaultSession",
      description: "Update the label or metadata of an Agent Vault session",
      tags: [ApiDocsTags.AgentVaultSessions],
      params: z.object({ sessionId: z.string().uuid().describe(AGENT_VAULT.SESSION.sessionId) }),
      body: z
        .object({
          label: agentVaultSessionLabelUpdateSchema.describe(AGENT_VAULT.SESSION.updateLabel),
          metadata: agentVaultSessionMetadataSchema.optional().describe(AGENT_VAULT.SESSION.updateMetadata)
        })
        .describe(docsExample({ label: EXAMPLE_SESSION.label, metadata: EXAMPLE_SESSION.metadata }))
        .refine((body) => body.label !== undefined || body.metadata !== undefined, {
          message: "Send a label, metadata, or both to update the session"
        }),
      response: {
        200: z.object({ session: SessionWithAccessBundleSchema }).describe(docsExample({ session: EXAMPLE_SESSION }))
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromSession(
        actorContext(req),
        req.params.sessionId
      );
      const { session, previousLabel, isChanged } = await server.services.agentVaultSession.updateSession({
        projectId,
        ctx: actorContext(req),
        sessionId: req.params.sessionId,
        label: req.body.label,
        metadata: req.body.metadata
      });

      if (isChanged) {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId,
          event: {
            type: EventType.AGENT_VAULT_SESSION_UPDATE,
            metadata: {
              sessionId: session.id,
              label: session.label,
              previousLabel,
              metadata: session.metadata,
              ...describeSessionForAudit(session),
              source: session.source,
              ...(session.client && { client: session.client })
            }
          }
        });
      }

      return { session };
    }
  });

  server.route({
    method: "POST",
    url: "/:sessionId/revoke",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "revokeAgentVaultSession",
      description: "Revoke an Agent Vault session",
      tags: [ApiDocsTags.AgentVaultSessions],
      params: z.object({ sessionId: z.string().uuid().describe(AGENT_VAULT.SESSION.sessionId) }),
      response: { 200: z.object({ session: SessionSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const projectId = await server.services.agentVaultProjectResolver.resolveFromSession(
        actorContext(req),
        req.params.sessionId
      );
      const { session, revokedNow } = await server.services.agentVaultSession.revokeSession({
        projectId,
        ctx: actorContext(req),
        sessionId: req.params.sessionId
      });

      // Revoking is idempotent, so a repeat would otherwise credit the second caller with a revocation.
      if (revokedNow) {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId,
          event: {
            type: EventType.AGENT_VAULT_SESSION_REVOKE,
            metadata: {
              sessionId: session.id,
              label: session.label,
              ...describeSessionForAudit(session),
              source: session.source,
              ...(session.client && { client: session.client })
            }
          }
        });

        emitAgentVaultTelemetry(server.services.telemetry, req, {
          event: PostHogEventTypes.AgentVaultSessionRevoked,
          properties: { sessionId: session.id }
        });
      }

      return { session };
    }
  });
};
