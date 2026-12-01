import {
  OrganizationsEeTelemetryEvent,
  registerEmailDomainRouter,
  registerOrgGroupRouter,
  registerOrgRoleRouter,
  registerSubOrgRouter,
  TDomains,
  TOrganizationsEeTelemetry
} from "@app/domains/domains";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { PostHogEventTypes, TPostHogEvent } from "@app/services/telemetry/telemetry-types";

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

// Mounts Organizations' EE routers under /api/v1, recording audit logs through the Audit Log domain and mapping telemetry onto its catalog.
export const registerOrganizationsEeRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const { auditLogRecorderService } = domains.auditLog;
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
    auditLogRecorderService,
    telemetry
  });
  await server.register(registerOrgRoleRouter, {
    prefix: "/organization",
    orgRoleService: domains.organizations.orgRoleService,
    auditLogRecorderService,
    telemetry
  });
  await server.register(registerOrgGroupRouter, {
    prefix: "/groups",
    orgGroupService: domains.organizationsEe.orgGroupService,
    auditLogRecorderService,
    telemetry
  });
  await server.register(registerSubOrgRouter, {
    prefix: "/sub-organizations",
    subOrgService: domains.organizationsEe.subOrgService,
    auditLogRecorderService
  });
};
