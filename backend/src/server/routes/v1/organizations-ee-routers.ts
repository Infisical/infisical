import {
  registerEmailDomainRouter,
  registerOrgGroupRouter,
  registerOrgRoleRouter,
  registerSubOrgRouter,
  TDomains
} from "@app/domains/domains";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";

// Mounts Organizations' EE routers under /api/v1, recording audit logs through the Audit Log domain and sending telemetry through the legacy telemetry service.
export const registerOrganizationsEeRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const { auditLogRecorderService } = domains.auditLog;
  const telemetry = domainTelemetryRecorder(() => server.services.telemetry);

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
