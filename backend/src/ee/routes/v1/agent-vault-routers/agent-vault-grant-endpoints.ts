import { z } from "zod";

import { AgentVaultGrantResource } from "@app/ee/services/agent-vault-grant/agent-vault-grant-types";
import { auditActorFields, TAgentVaultActorName } from "@app/ee/services/agent-vault/agent-vault-actor-name-fns";
import { AgentVaultMemberType } from "@app/ee/services/agent-vault/agent-vault-enums";
import { Event, EventType } from "@app/ee/services/audit-log/audit-log-types";
import { AGENT_VAULT } from "@app/lib/api-docs";
import { ApiDocsTags } from "@app/lib/api-docs/constants";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit, writeLimit } from "@app/server/config/rateLimiter";
import { emitAgentVaultTelemetry } from "@app/server/lib/telemetry";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";

import { actorContext } from "./agent-vault-router-fns";
import {
  AgentVaultActorRefSchema,
  agentVaultCreatedMemberSchema,
  agentVaultGrantIdsSchema,
  agentVaultGrantMemberSchemas,
  agentVaultListQuery
} from "./agent-vault-schemas";

type TGrantChange = "add" | "remove";

type TGrantedMember = {
  type: AgentVaultMemberType;
  id: string;
  actorName?: TAgentVaultActorName;
  expiresAt?: Date | null;
};

type TGrantedResource = { id: string; name: string };

const GRANT_ENDPOINTS = {
  [AgentVaultGrantResource.Service]: {
    idParam: "serviceId",
    noun: "service",
    operationNoun: "Service",
    tag: ApiDocsTags.AgentVaultServices,
    idDescription: AGENT_VAULT.SERVICE.serviceId,
    docs: AGENT_VAULT.SERVICE_MEMBER,
    revokeNote: " Members who reach the service only through this grant lose their personal values for it."
  },
  [AgentVaultGrantResource.Skill]: {
    idParam: "skillId",
    noun: "skill",
    operationNoun: "Skill",
    tag: ApiDocsTags.AgentVaultSkills,
    idDescription: AGENT_VAULT.SKILL.skillId,
    docs: AGENT_VAULT.SKILL_MEMBER,
    revokeNote: ""
  }
} as const;

const auditEventOf = (
  resource: AgentVaultGrantResource,
  change: TGrantChange,
  granted: TGrantedResource,
  member: TGrantedMember
): Event => {
  if (resource === AgentVaultGrantResource.Service) {
    return {
      type: change === "add" ? EventType.AGENT_VAULT_SERVICE_MEMBER_ADD : EventType.AGENT_VAULT_SERVICE_MEMBER_REMOVE,
      metadata: {
        serviceId: granted.id,
        serviceName: granted.name,
        ...auditActorFields(member),
        ...(member.expiresAt && { expiresAt: member.expiresAt.toISOString() })
      }
    };
  }
  return {
    type: change === "add" ? EventType.AGENT_VAULT_SKILL_MEMBER_ADD : EventType.AGENT_VAULT_SKILL_MEMBER_REMOVE,
    metadata: { skillId: granted.id, skillName: granted.name, ...auditActorFields(member) }
  };
};

const telemetryEventOf = (
  resource: AgentVaultGrantResource,
  change: TGrantChange,
  granted: TGrantedResource,
  member: TGrantedMember
): Parameters<typeof emitAgentVaultTelemetry>[2] => {
  if (resource === AgentVaultGrantResource.Service) {
    return {
      event:
        change === "add"
          ? PostHogEventTypes.AgentVaultServiceMemberAdded
          : PostHogEventTypes.AgentVaultServiceMemberRemoved,
      properties: { serviceId: granted.id, memberType: member.type }
    };
  }
  return {
    event:
      change === "add" ? PostHogEventTypes.AgentVaultSkillMemberAdded : PostHogEventTypes.AgentVaultSkillMemberRemoved,
    properties: { skillId: granted.id, memberType: member.type }
  };
};

// The grants of one service or skill, at /:serviceId/members or /:skillId/members beside the resource's other routes.
// They are the access bundle member routes, applied to a single resource.
export const registerAgentVaultGrantEndpoints = (server: FastifyZodProvider, resource: AgentVaultGrantResource) => {
  const { idParam, noun, operationNoun, tag, idDescription, docs, revokeNote } = GRANT_ENDPOINTS[resource];
  const paramsSchema = z.object({ [idParam]: z.string().uuid().describe(idDescription) });
  const resourceIdOf = (params: unknown) => (params as Record<string, string>)[idParam];
  const supportsExpiry = resource === AgentVaultGrantResource.Service;
  const memberSchemas = agentVaultGrantMemberSchemas(docs, supportsExpiry);

  const resolveProjectId = (req: Parameters<typeof actorContext>[0], resourceId: string) =>
    resource === AgentVaultGrantResource.Service
      ? server.services.agentVaultProjectResolver.resolveFromService(actorContext(req), resourceId)
      : server.services.agentVaultProjectResolver.resolveFromSkill(actorContext(req), resourceId);

  server.route({
    method: "GET",
    url: `/:${idParam}/members`,
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: `listAgentVault${operationNoun}Members`,
      description: `List the users, machine identities and groups granted an Agent Vault ${noun} directly. Those who reach it through an access bundle are listed on the bundle.`,
      tags: [tag],
      params: paramsSchema,
      querystring: z.object({
        actorType: z.nativeEnum(AgentVaultMemberType).optional().describe(AGENT_VAULT.MEMBER.actorTypeFilter),
        ...agentVaultListQuery(AGENT_VAULT.MEMBER)
      }),
      response: { 200: z.object({ members: memberSchemas.member.array(), totalCount: z.number() }) }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const resourceId = resourceIdOf(req.params);
      const projectId = await resolveProjectId(req, resourceId);
      return server.services.agentVaultGrant.listMembers({
        projectId,
        ctx: actorContext(req),
        resource,
        resourceId,
        ...req.query
      });
    }
  });

  server.route({
    method: "GET",
    url: `/:${idParam}/members/available`,
    config: { rateLimit: readLimit },
    schema: {
      hide: false,
      operationId: `listAvailableAgentVault${operationNoun}Members`,
      description: `List the Agent Vault members who can still be granted a ${noun} directly`,
      tags: [tag],
      params: paramsSchema,
      querystring: z.object({
        actorType: z
          .nativeEnum(AgentVaultMemberType)
          .optional()
          .describe(AGENT_VAULT.AVAILABLE_GRANTEE.actorTypeFilter),
        ...agentVaultListQuery(AGENT_VAULT.AVAILABLE_GRANTEE)
      }),
      response: {
        200: z.object({ members: memberSchemas.candidate.array(), totalCount: z.number() })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    handler: async (req) => {
      const resourceId = resourceIdOf(req.params);
      const projectId = await resolveProjectId(req, resourceId);
      return server.services.agentVaultGrant.listAvailableMembers({
        projectId,
        ctx: actorContext(req),
        resource,
        resourceId,
        ...req.query
      });
    }
  });

  const registerAddMembers = (kind: "permanent" | "temporary") => {
    const temporary = kind === "temporary";
    server.route({
      method: "POST",
      url: temporary ? `/:${idParam}/members/temporary` : `/:${idParam}/members`,
      config: { rateLimit: writeLimit },
      schema: {
        hide: false,
        operationId: temporary ? "addTemporaryAgentVaultServiceMembers" : `addAgentVault${operationNoun}Members`,
        description: temporary
          ? "Grant an Agent Vault service directly to users, machine identities or groups for a limited time"
          : `Grant an Agent Vault ${noun} to users, machine identities or groups directly, without an access bundle`,
        tags: [tag],
        params: paramsSchema,
        body: agentVaultGrantIdsSchema(docs, `Grant a ${noun} to`, temporary),
        response: {
          200: z.object({
            members: agentVaultCreatedMemberSchema(temporary).array(),
            skipped: AgentVaultActorRefSchema.array().describe(docs.skipped)
          })
        }
      },
      onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
      handler: async (req) => {
        const resourceId = resourceIdOf(req.params);
        const projectId = await resolveProjectId(req, resourceId);
        const {
          members,
          skipped,
          resource: granted
        } = await server.services.agentVaultGrant.addMembers({
          ...req.body,
          projectId,
          ctx: actorContext(req),
          resource,
          resourceId
        });

        await Promise.all(
          members.map((member) =>
            server.services.auditLog.createAuditLog({
              ...req.auditLogInfo,
              orgId: req.actor.orgId,
              projectId,
              event: auditEventOf(resource, "add", granted, member)
            })
          )
        );

        members.forEach((member) =>
          emitAgentVaultTelemetry(server.services.telemetry, req, telemetryEventOf(resource, "add", granted, member))
        );

        return { members, skipped };
      }
    });
  };

  registerAddMembers("permanent");
  if (supportsExpiry) registerAddMembers("temporary");

  server.route({
    method: "DELETE",
    url: `/:${idParam}/members`,
    config: { rateLimit: writeLimit },
    schema: {
      hide: false,
      operationId: `revokeAgentVault${operationNoun}Members`,
      description: `Revoke the direct grant of an Agent Vault ${noun} from users, machine identities or groups. Access through an access bundle stays.${revokeNote}`,
      tags: [tag],
      params: paramsSchema,
      body: agentVaultGrantIdsSchema(
        {
          userIds: docs.revokeUserIds,
          machineIdentityIds: docs.revokeMachineIdentityIds,
          groupIds: docs.revokeGroupIds
        },
        `Revoke a ${noun} from`
      ),
      response: {
        200: z.object({
          members: AgentVaultActorRefSchema.array(),
          skipped: AgentVaultActorRefSchema.array().describe(docs.revokeSkipped)
        })
      }
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      const resourceId = resourceIdOf(req.params);
      const projectId = await resolveProjectId(req, resourceId);
      const {
        members,
        skipped,
        resource: granted
      } = await server.services.agentVaultGrant.revokeMembers({
        projectId,
        ctx: actorContext(req),
        resource,
        resourceId,
        ...req.body
      });

      await Promise.all(
        members.map((member) =>
          server.services.auditLog.createAuditLog({
            ...req.auditLogInfo,
            orgId: req.actor.orgId,
            projectId,
            event: auditEventOf(resource, "remove", granted, member)
          })
        )
      );

      members.forEach((member) =>
        emitAgentVaultTelemetry(server.services.telemetry, req, telemetryEventOf(resource, "remove", granted, member))
      );

      return { members, skipped };
    }
  });
};
