import {
  registerEmailDomainRouter,
  registerOrgGroupRouter,
  registerOrgRoleRouter,
  registerSubOrgRouter,
  registerUserGroupMemberRouter,
  TDomains
} from "@app/domains/domains";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";

export const registerOrganizationsEeRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const { auditLogRecorderService } = domains.auditLogCore;
  const telemetry = domainTelemetryRecorder(() => server.services.telemetry);

  await server.register(registerEmailDomainRouter, {
    prefix: "/email-domains",
    emailDomainService: domains.organizationsEe.emailDomainService,
    auditLogRecorderService,
    telemetry
  });
  await server.register(registerOrgRoleRouter, {
    prefix: "/organization",
    orgRoleService: domains.orgManagement.orgRoleService,
    auditLogRecorderService,
    telemetry
  });
  await server.register(registerOrgGroupRouter, {
    prefix: "/groups",
    orgGroupService: domains.orgManagementEe.orgGroupService,
    auditLogRecorderService,
    telemetry
  });
  await server.register(registerSubOrgRouter, {
    prefix: "/sub-organizations",
    subOrgService: domains.orgManagementEe.subOrgService,
    auditLogRecorderService
  });
  await server.register(registerUserGroupMemberRouter, {
    prefix: "/groups",
    userGroupMemberService: domains.orgManagementEe.userGroupMemberService,
    auditLogRecorderService,
    telemetry
  });
};
