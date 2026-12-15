import {
  registerDeprecatedProjectRoleRouter,
  registerDeprecatedProjectRoleV2Router,
  registerProjectKmsRouter,
  registerProjectPermissionsRouter,
  registerProjectRoleRouter,
  registerProjectTemplateRouter,
  registerProjectTemplateV2Router,
  registerUserProjectPrivilegeRouter,
  TDomains
} from "@app/domains/domains";
import { registerIdentityProjectAdditionalPrivilegeRouter } from "@app/ee/routes/v1/identity-project-additional-privilege-router";
import { domainTelemetryRecorder } from "@app/server/lib/telemetry";

export const registerProjectsEeRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const telemetry = domainTelemetryRecorder(() => server.services.telemetry);
  const { auditLogRecorderService } = domains.auditLog;
  const { projectsService } = domains.projects;
  const { projectRoleService } = domains.projectManagement;
  await server.register(registerProjectRoleRouter, {
    prefix: "/projects",
    projectRoleService,
    auditLogRecorderService,
    telemetry
  });
  await server.register(registerDeprecatedProjectRoleRouter, {
    prefix: "/workspace",
    projectRoleService,
    projectsService,
    auditLogRecorderService,
    telemetry
  });

  await server.register(registerProjectPermissionsRouter, {
    prefix: "/projects",
    projectPermissionsService: domains.projectManagementEe.projectPermissionsService
  });
  await server.register(registerProjectKmsRouter, {
    prefix: "/projects",
    projectEncryptionService: domains.projectManagementEe.projectEncryptionService,
    auditLogRecorderService
  });
  await server.register(registerProjectTemplateRouter, {
    prefix: "/project-templates",
    projectTemplateService: domains.projectManagementEe.projectTemplateService,
    auditLogRecorderService,
    telemetry
  });
  const { projectPrivilegeService } = domains.projectManagementEe;
  await server.register(registerUserProjectPrivilegeRouter, {
    prefix: "/user-project-additional-privilege",
    projectPrivilegeService
  });
  await server.register(registerIdentityProjectAdditionalPrivilegeRouter, {
    prefix: "/additional-privilege/identity",
    projectPrivilegeService
  });
};

// Project templates v2, and the deprecated /api/v2/workspace role routes, which answer like /api/v1/projects.
export const registerProjectsEeV2Routers = async (server: FastifyZodProvider, domains: TDomains) => {
  const telemetry = domainTelemetryRecorder(() => server.services.telemetry);
  const { auditLogRecorderService } = domains.auditLog;
  const { projectRoleService } = domains.projectManagement;
  await server.register(registerDeprecatedProjectRoleV2Router, {
    prefix: "/workspace",
    projectRoleService,
    auditLogRecorderService,
    telemetry
  });
  await server.register(registerProjectTemplateV2Router, {
    prefix: "/project-templates",
    projectTemplateV2Service: domains.projectManagementEe.projectTemplateV2Service,
    auditLogRecorderService
  });
};
