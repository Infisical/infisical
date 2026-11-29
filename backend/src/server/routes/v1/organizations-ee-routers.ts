import type { FastifyRequest } from "fastify";

import {
  OrganizationsEeAuditEvent,
  OrganizationsEeTelemetryEvent,
  registerEmailDomainRouter,
  registerOrgGroupRouter,
  registerOrgRoleRouter,
  registerSubOrgRouter,
  TDomains,
  TOrganizationsEeAuditLog,
  TOrganizationsEeTelemetry
} from "@app/domains/domains";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { PostHogEventTypes, TPostHogEvent } from "@app/services/telemetry/telemetry-types";

const ORGANIZATIONS_EE_AUDIT_EVENTS: Record<OrganizationsEeAuditEvent, EventType> = {
  [OrganizationsEeAuditEvent.CreateEmailDomain]: EventType.CREATE_EMAIL_DOMAIN,
  [OrganizationsEeAuditEvent.VerifyEmailDomain]: EventType.VERIFY_EMAIL_DOMAIN,
  [OrganizationsEeAuditEvent.DeleteEmailDomain]: EventType.DELETE_EMAIL_DOMAIN,
  [OrganizationsEeAuditEvent.CreateOrgRole]: EventType.CREATE_ORG_ROLE,
  [OrganizationsEeAuditEvent.UpdateOrgRole]: EventType.UPDATE_ORG_ROLE,
  [OrganizationsEeAuditEvent.DeleteOrgRole]: EventType.DELETE_ORG_ROLE,
  [OrganizationsEeAuditEvent.CreateGroup]: EventType.CREATE_GROUP,
  [OrganizationsEeAuditEvent.UpdateGroup]: EventType.UPDATE_GROUP,
  [OrganizationsEeAuditEvent.UpdateSubOrganization]: EventType.UPDATE_SUB_ORGANIZATION,
  [OrganizationsEeAuditEvent.JoinSubOrganization]: EventType.JOIN_SUB_ORGANIZATION
};

const ORGANIZATIONS_EE_TELEMETRY_EVENTS: Record<OrganizationsEeTelemetryEvent, PostHogEventTypes> = {
  [OrganizationsEeTelemetryEvent.EmailDomainCreated]: PostHogEventTypes.EmailDomainCreated,
  [OrganizationsEeTelemetryEvent.EmailDomainVerified]: PostHogEventTypes.EmailDomainVerified,
  [OrganizationsEeTelemetryEvent.EmailDomainDeleted]: PostHogEventTypes.EmailDomainDeleted,
  [OrganizationsEeTelemetryEvent.CustomRoleCreated]: PostHogEventTypes.CustomRoleCreated,
  [OrganizationsEeTelemetryEvent.CustomRoleUpdated]: PostHogEventTypes.CustomRoleUpdated,
  [OrganizationsEeTelemetryEvent.CustomRoleDeleted]: PostHogEventTypes.CustomRoleDeleted,
  [OrganizationsEeTelemetryEvent.GroupCreated]: PostHogEventTypes.GroupCreated,
  [OrganizationsEeTelemetryEvent.GroupUpdated]: PostHogEventTypes.GroupUpdated
};

// Mounts Organizations' EE routers under /api/v1, mapping their audit and telemetry events onto the catalogs.
export const registerOrganizationsEeRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const auditLog: TOrganizationsEeAuditLog = {
    record: (req: FastifyRequest, { type, metadata }) =>
      server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        orgId: req.actor.orgId,
        event: { type: ORGANIZATIONS_EE_AUDIT_EVENTS[type], metadata }
      } as Parameters<typeof server.services.auditLog.createAuditLog>[0])
  };
  const telemetry: TOrganizationsEeTelemetry = {
    record: (req, { event, organizationId, properties }) => {
      void server.services.telemetry
        .sendPostHogEvents({
          event: ORGANIZATIONS_EE_TELEMETRY_EVENTS[event],
          distinctId: getTelemetryDistinctId(req),
          organizationId,
          properties
        } as TPostHogEvent)
        .catch(() => {});
    }
  };

  await server.register(registerEmailDomainRouter, {
    prefix: "/email-domains",
    emailDomainService: domains.organizationsEe.emailDomainService,
    auditLog,
    telemetry
  });
  await server.register(registerOrgRoleRouter, {
    prefix: "/organization",
    orgRoleService: domains.organizations.orgRoleService,
    auditLog,
    telemetry
  });
  await server.register(registerOrgGroupRouter, {
    prefix: "/groups",
    orgGroupService: domains.organizationsEe.orgGroupService,
    auditLog,
    telemetry
  });
  await server.register(registerSubOrgRouter, {
    prefix: "/sub-organizations",
    subOrgService: domains.organizationsEe.subOrgService,
    auditLog
  });
};
