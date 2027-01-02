import { z } from "zod";

import { AgentVaultDelegationScope, AgentVaultMemberType } from "@app/ee/services/agent-vault/agent-vault-enums";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { AGENT_VAULT } from "@app/lib/api-docs";
import { ApiDocsTags } from "@app/lib/api-docs/constants";
import { AuthMode } from "@app/lib/auth/actor-types";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { emitAgentVaultTelemetry } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";

import { actorContext, resolveRequestedProjectId } from "./agent-vault-router-fns";
import { AgentVaultProductMemberSchema, agentVaultListQuery, AgentVaultProjectIdSchema } from "./agent-vault-schemas";

const MAX_DELEGATION_SUBJECTS = 100;

const DelegationScopeSchema = z
  .nativeEnum(AgentVaultDelegationScope)
  .describe(JSON.stringify({ description: AGENT_VAULT.DELEGATION.scope, example: AgentVaultDelegationScope.Selected }));

const DelegationUserSchema = z.object({
  id: z.string().uuid().describe(AGENT_VAULT.DELEGATION.userId),
  username: z.string().describe(AGENT_VAULT.DELEGATION.username),
  email: z.string().nullable().describe(AGENT_VAULT.DELEGATION.email),
  firstName: z.string().nullable().describe(AGENT_VAULT.DELEGATION.firstName),
  lastName: z.string().nullable().describe(AGENT_VAULT.DELEGATION.lastName),
  addedAt: z.date().describe(AGENT_VAULT.DELEGATION.addedAt)
});

const DelegationGroupSchema = z.object({
  id: z.string().uuid().describe(AGENT_VAULT.DELEGATION.groupId),
  name: z.string().describe(AGENT_VAULT.DELEGATION.groupName),
  addedAt: z.date().describe(AGENT_VAULT.DELEGATION.addedAt)
});

const DelegationSchema = z.object({
  machineIdentity: z
    .object({
      id: z.string().uuid().describe(AGENT_VAULT.DELEGATION.machineIdentityId),
      name: z.string().describe(AGENT_VAULT.DELEGATION.machineIdentityName)
    })
    .describe(AGENT_VAULT.DELEGATION.machineIdentity),
  scope: DelegationScopeSchema,
  users: DelegationUserSchema.array().describe(AGENT_VAULT.DELEGATION.users),
  groups: DelegationGroupSchema.array().describe(AGENT_VAULT.DELEGATION.groups),
  createdAt: z.date().describe(AGENT_VAULT.DELEGATION.createdAt),
  updatedAt: z.date().describe(AGENT_VAULT.DELEGATION.updatedAt)
});

const missingItemsSchema = (docs: { id: string; name: string }, description: string) =>
  z
    .object({ id: z.string().uuid().describe(docs.id), name: z.string().describe(docs.name) })
    .array()
    .describe(description);

const missingAccessBundlesSchema = (description: string) =>
  missingItemsSchema(
    { id: AGENT_VAULT.DELEGATION.accessBundleId, name: AGENT_VAULT.DELEGATION.accessBundleName },
    description
  );

const missingServicesSchema = (description: string) =>
  missingItemsSchema({ id: AGENT_VAULT.DELEGATION.serviceId, name: AGENT_VAULT.DELEGATION.serviceName }, description);

const missingSkillsSchema = (description: string) =>
  missingItemsSchema({ id: AGENT_VAULT.DELEGATION.skillId, name: AGENT_VAULT.DELEGATION.skillName }, description);

// Only one delegation at a time says what its machine identity can't act on: working that out reads the access of
// every user it covers, too much for a list.
const DelegationDetailSchema = DelegationSchema.extend({
  users: DelegationUserSchema.extend({
    missingAccessBundles: missingAccessBundlesSchema(AGENT_VAULT.DELEGATION.userMissingAccessBundles),
    missingServices: missingServicesSchema(AGENT_VAULT.DELEGATION.userMissingServices),
    missingSkills: missingSkillsSchema(AGENT_VAULT.DELEGATION.userMissingSkills)
  })
    .array()
    .describe(AGENT_VAULT.DELEGATION.users),
  groups: DelegationGroupSchema.extend({
    missingAccessBundles: missingAccessBundlesSchema(AGENT_VAULT.DELEGATION.groupMissingAccessBundles),
    missingServices: missingServicesSchema(AGENT_VAULT.DELEGATION.groupMissingServices),
    missingSkills: missingSkillsSchema(AGENT_VAULT.DELEGATION.groupMissingSkills)
  })
    .array()
    .describe(AGENT_VAULT.DELEGATION.groups),
  missingAccessBundles: missingAccessBundlesSchema(AGENT_VAULT.DELEGATION.missingAccessBundles),
  missingServices: missingServicesSchema(AGENT_VAULT.DELEGATION.missingServices),
  missingSkills: missingSkillsSchema(AGENT_VAULT.DELEGATION.missingSkills)
});

const subjectIdsSchema = (description: string, example: string) =>
  z
    .string()
    .uuid()
    .array()
    .max(MAX_DELEGATION_SUBJECTS)
    .default([])
    .transform((ids) => [...new Set(ids)])
    .describe(JSON.stringify({ description, example: [example] }));

const SubjectChangeBodySchema = (docs: { userIds: string; groupIds: string }) =>
  z
    .object({
      userIds: subjectIdsSchema(docs.userIds, "3c90c3cc-0d44-4b50-8888-8dd25736052a"),
      groupIds: subjectIdsSchema(docs.groupIds, "7b1e4f2a-9c3d-4a6b-8e5f-1d2c3b4a5e6f")
    })
    .refine((val) => val.userIds.length + val.groupIds.length > 0, {
      message: "Name at least one user or group."
    });

// A delegation is addressed by its machine identity, which can belong to several projects, so every route names the
// project in the query string, whatever its method.
const projectQuery = z.object({ projectId: AgentVaultProjectIdSchema });

const machineIdentityParams = z.object({
  machineIdentityId: z.string().uuid().describe(AGENT_VAULT.DELEGATION.machineIdentityId)
});

const auditDelegationFields = (delegation: z.infer<typeof DelegationSchema>) => ({
  machineIdentityId: delegation.machineIdentity.id,
  machineIdentityName: delegation.machineIdentity.name,
  scope: delegation.scope,
  users: delegation.users.map((user) => ({ userId: user.id, userName: user.username })),
  groups: delegation.groups.map((group) => ({ groupId: group.id, groupName: group.name }))
});

const telemetryDelegationFields = (delegation: z.infer<typeof DelegationSchema>) => ({
  scope: delegation.scope,
  userCount: delegation.users.length,
  groupCount: delegation.groups.length
});

// None of these accept AuthMode.OAUTH: a delegation lets an identity act as other users, which no third-party application
// should be able to grant.
export const registerAgentVaultDelegationRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "listAgentVaultDelegations",
      description: "List the machine identities that can start Agent Vault sessions on behalf of users",
      tags: [ApiDocsTags.AgentVaultDelegations],
      querystring: z.object({
        machineIdentityIds: z
          .string()
          .trim()
          // Room for 100 IDs with a separator and spaces, so the 100-ID limit below is the one that answers.
          .max(100 * 40)
          .optional()
          .transform((val) => (val ? [...new Set(val.split(",").map((id) => id.trim()))] : undefined))
          .pipe(z.string().uuid().array().max(100).optional())
          .describe(AGENT_VAULT.DELEGATION.machineIdentityIds),
        limit: z.coerce.number().int().min(1).max(100).default(100).describe(AGENT_VAULT.DELEGATION.limit),
        offset: z.coerce.number().int().min(0).max(10000).default(0).describe(AGENT_VAULT.DELEGATION.offset),
        projectId: AgentVaultProjectIdSchema
      }),
      response: {
        200: z.object({
          delegations: DelegationSchema.array(),
          totalCount: z.number().describe(AGENT_VAULT.DELEGATION.totalCount)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { projectId: requestedProjectId, ...query } = req.query;
      const projectId = await resolveRequestedProjectId(req, requestedProjectId, "query");
      return server.services.agentVaultDelegation.listDelegations({
        ...query,
        projectId,
        ctx: actorContext(req)
      });
    }
  });

  server.route({
    method: "GET",
    url: "/:machineIdentityId",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "getAgentVaultDelegation",
      description:
        "Get which users a machine identity can start Agent Vault sessions on behalf of. A machine identity can read its own.",
      tags: [ApiDocsTags.AgentVaultDelegations],
      params: machineIdentityParams,
      querystring: projectQuery,
      response: { 200: z.object({ delegation: DelegationDetailSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await resolveRequestedProjectId(req, req.query.projectId, "query");
      return server.services.agentVaultDelegation.getDelegation({
        projectId,
        ctx: actorContext(req),
        machineIdentityId: req.params.machineIdentityId
      });
    }
  });

  server.route({
    method: "PUT",
    url: "/:machineIdentityId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "setAgentVaultDelegation",
      description:
        "Set which users a machine identity can start Agent Vault sessions on behalf of, replacing any delegation it has",
      tags: [ApiDocsTags.AgentVaultDelegations],
      params: machineIdentityParams,
      querystring: projectQuery,
      body: z
        .object({
          scope: DelegationScopeSchema,
          userIds: z
            .string()
            .uuid()
            .array()
            .max(MAX_DELEGATION_SUBJECTS)
            .default([])
            .transform((ids) => [...new Set(ids)])
            .describe(
              JSON.stringify({
                description: AGENT_VAULT.DELEGATION.userIds,
                example: ["3c90c3cc-0d44-4b50-8888-8dd25736052a"]
              })
            ),
          groupIds: z
            .string()
            .uuid()
            .array()
            .max(MAX_DELEGATION_SUBJECTS)
            .default([])
            .transform((ids) => [...new Set(ids)])
            .describe(
              JSON.stringify({
                description: AGENT_VAULT.DELEGATION.groupIds,
                example: ["7b1e4f2a-9c3d-4a6b-8e5f-1d2c3b4a5e6f"]
              })
            )
        })
        .superRefine((val, ctx) => {
          const named = val.userIds.length + val.groupIds.length;
          if (val.scope === AgentVaultDelegationScope.AllMembers && named) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                "A delegation to all members names no users or groups. Remove them, or set the scope to selected."
            });
          }
          if (val.scope === AgentVaultDelegationScope.Selected && !named) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "Name at least one user or group, or set the scope to all-members."
            });
          }
        }),
      response: { 200: z.object({ delegation: DelegationDetailSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await resolveRequestedProjectId(req, req.query.projectId, "query");
      const { delegation: saved } = await server.services.agentVaultDelegation.setDelegation({
        ...req.body,
        projectId,
        ctx: actorContext(req),
        machineIdentityId: req.params.machineIdentityId
      });

      // Before the missing bundles are worked out, so a failure there still leaves the committed save audited.
      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: { type: EventType.AGENT_VAULT_DELEGATION_SET, metadata: auditDelegationFields(saved) }
      });
      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: TelemetryEventType.AgentVaultDelegationSet,
        properties: telemetryDelegationFields(saved)
      });

      const delegation = await server.services.agentVaultDelegation.withMissingAccess({
        projectId,
        ctx: actorContext(req),
        delegation: saved
      });
      return { delegation };
    }
  });

  server.route({
    method: "GET",
    url: "/:machineIdentityId/subjects/available",
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: "listAvailableAgentVaultDelegationSubjects",
      description: "List the Agent Vault users and groups that can still be added to a machine identity's delegation",
      tags: [ApiDocsTags.AgentVaultDelegations],
      params: machineIdentityParams,
      querystring: z.object({
        actorType: z
          .enum([AgentVaultMemberType.User, AgentVaultMemberType.Group])
          .optional()
          .describe(AGENT_VAULT.AVAILABLE_DELEGATION_SUBJECT.actorTypeFilter),
        ...agentVaultListQuery(AGENT_VAULT.AVAILABLE_DELEGATION_SUBJECT),
        projectId: AgentVaultProjectIdSchema
      }),
      response: {
        200: z.object({
          members: AgentVaultProductMemberSchema.array(),
          totalCount: z.number().describe(AGENT_VAULT.AVAILABLE_DELEGATION_SUBJECT.totalCount)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const { projectId: requestedProjectId, ...query } = req.query;
      const projectId = await resolveRequestedProjectId(req, requestedProjectId, "query");
      return server.services.agentVaultDelegation.listAvailableDelegationSubjects({
        ...query,
        projectId,
        ctx: actorContext(req),
        machineIdentityId: req.params.machineIdentityId
      });
    }
  });

  server.route({
    method: "POST",
    url: "/:machineIdentityId/subjects",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "addAgentVaultDelegationSubjects",
      description:
        "Add users and groups to a machine identity's delegation, keeping the ones it already names. Creates a delegation to the users and groups named if the machine identity has none.",
      tags: [ApiDocsTags.AgentVaultDelegations],
      params: machineIdentityParams,
      querystring: projectQuery,
      body: SubjectChangeBodySchema({
        userIds: AGENT_VAULT.DELEGATION.addUserIds,
        groupIds: AGENT_VAULT.DELEGATION.addGroupIds
      }),
      response: { 200: z.object({ delegation: DelegationDetailSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await resolveRequestedProjectId(req, req.query.projectId, "query");
      const { delegation: saved, isChanged } = await server.services.agentVaultDelegation.addDelegationSubjects({
        ...req.body,
        projectId,
        ctx: actorContext(req),
        machineIdentityId: req.params.machineIdentityId
      });

      if (isChanged) {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId,
          event: { type: EventType.AGENT_VAULT_DELEGATION_SET, metadata: auditDelegationFields(saved) }
        });
        emitAgentVaultTelemetry(server.services.telemetry, req, {
          event: TelemetryEventType.AgentVaultDelegationSet,
          properties: telemetryDelegationFields(saved)
        });
      }

      const delegation = await server.services.agentVaultDelegation.withMissingAccess({
        projectId,
        ctx: actorContext(req),
        delegation: saved
      });
      return { delegation };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:machineIdentityId/subjects",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "removeAgentVaultDelegationSubjects",
      description:
        "Take users and groups out of a machine identity's delegation. Taking out the last one removes the delegation, and the sessions it started for them stop working.",
      tags: [ApiDocsTags.AgentVaultDelegations],
      params: machineIdentityParams,
      querystring: projectQuery,
      body: SubjectChangeBodySchema({
        userIds: AGENT_VAULT.DELEGATION.removeUserIds,
        groupIds: AGENT_VAULT.DELEGATION.removeGroupIds
      }),
      response: {
        200: z.object({
          delegation: DelegationDetailSchema.nullable().describe(AGENT_VAULT.DELEGATION.afterRemove)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await resolveRequestedProjectId(req, req.query.projectId, "query");
      const {
        delegation: saved,
        previous,
        isChanged
      } = await server.services.agentVaultDelegation.removeDelegationSubjects({
        ...req.body,
        projectId,
        ctx: actorContext(req),
        machineIdentityId: req.params.machineIdentityId
      });

      // Taking out the last user or group ends the delegation, so it's audited as one being removed, naming who it
      // covered. Naming only users and groups it doesn't hold changes nothing and writes nothing.
      if (isChanged) {
        await server.services.auditLog.createAuditLog({
          ...req.auditLogInfo,
          orgId: req.actor.orgId,
          projectId,
          event: saved
            ? { type: EventType.AGENT_VAULT_DELEGATION_SET, metadata: auditDelegationFields(saved) }
            : { type: EventType.AGENT_VAULT_DELEGATION_DELETE, metadata: auditDelegationFields(previous) }
        });
        emitAgentVaultTelemetry(
          server.services.telemetry,
          req,
          saved
            ? { event: TelemetryEventType.AgentVaultDelegationSet, properties: telemetryDelegationFields(saved) }
            : { event: TelemetryEventType.AgentVaultDelegationDeleted, properties: telemetryDelegationFields(previous) }
        );
      }

      if (!saved) return { delegation: null };
      const delegation = await server.services.agentVaultDelegation.withMissingAccess({
        projectId,
        ctx: actorContext(req),
        delegation: saved
      });
      return { delegation };
    }
  });

  server.route({
    method: "DELETE",
    url: "/:machineIdentityId",
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: "deleteAgentVaultDelegation",
      description:
        "Stop a machine identity from starting Agent Vault sessions on behalf of users. Sessions it already started stop working.",
      tags: [ApiDocsTags.AgentVaultDelegations],
      params: machineIdentityParams,
      querystring: projectQuery,
      response: { 200: z.object({ delegation: DelegationSchema }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const projectId = await resolveRequestedProjectId(req, req.query.projectId, "query");
      const { delegation } = await server.services.agentVaultDelegation.deleteDelegation({
        projectId,
        ctx: actorContext(req),
        machineIdentityId: req.params.machineIdentityId
      });

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        projectId,
        event: {
          type: EventType.AGENT_VAULT_DELEGATION_DELETE,
          metadata: auditDelegationFields(delegation)
        }
      });
      emitAgentVaultTelemetry(server.services.telemetry, req, {
        event: TelemetryEventType.AgentVaultDelegationDeleted,
        properties: telemetryDelegationFields(delegation)
      });

      return { delegation };
    }
  });
};
