import {
  ProjectsEeTelemetryEvent,
  registerDeprecatedProjectRoleRouter,
  registerDeprecatedProjectRoleV2Router,
  registerProjectKmsRouter,
  registerProjectPermissionsRouter,
  registerProjectRoleRouter,
  registerProjectTemplateRouter,
  registerUserProjectPrivilegeRouter,
  TDomains,
  TProjectsEeTelemetry
} from "@app/domains/domains";
import { registerIdentityProjectAdditionalPrivilegeRouter } from "@app/ee/routes/v1/identity-project-additional-privilege-router";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { PostHogEventTypes, TPostHogEvent } from "@app/services/telemetry/telemetry-types";

const PROJECTS_EE_TELEMETRY_EVENTS: Record<ProjectsEeTelemetryEvent, PostHogEventTypes> = {
  [ProjectsEeTelemetryEvent.ProjectTemplateCreated]: PostHogEventTypes.ProjectTemplateCreated,
  [ProjectsEeTelemetryEvent.ProjectTemplateUpdated]: PostHogEventTypes.ProjectTemplateUpdated,
  [ProjectsEeTelemetryEvent.ProjectTemplateDeleted]: PostHogEventTypes.ProjectTemplateDeleted,
  [ProjectsEeTelemetryEvent.CustomRoleCreated]: PostHogEventTypes.CustomRoleCreated,
  [ProjectsEeTelemetryEvent.CustomRoleUpdated]: PostHogEventTypes.CustomRoleUpdated,
  [ProjectsEeTelemetryEvent.CustomRoleDeleted]: PostHogEventTypes.CustomRoleDeleted
};

const auditAndTelemetry = (server: FastifyZodProvider) => {
  const telemetry: TProjectsEeTelemetry = {
    record: (req, { event, organizationId, properties }) => {
      void server.services.telemetry
        .sendPostHogEvents({
          event: PROJECTS_EE_TELEMETRY_EVENTS[event],
          distinctId: getTelemetryDistinctId(req),
          organizationId,
          properties
        } as TPostHogEvent)
        .catch(() => {});
    }
  };
  return { telemetry };
};

// Mounts Projects' EE routers under /api/v1, recording audit logs through the Audit Log domain and mapping telemetry onto its catalog.
export const registerProjectsEeRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const { telemetry } = auditAndTelemetry(server);
  const { auditLogRecorderService } = domains.auditLog;
  const { projectsService } = domains.projects;
  const { projectRoleService } = domains.projectManagement;
  await server.register(registerProjectRoleRouter, {
    prefix: "/projects",
    projectRoleService,
    projectsService,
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

// The deprecated /api/v2/workspace role routes, which answer like /api/v1/projects.
export const registerProjectsEeV2Routers = async (server: FastifyZodProvider, domains: TDomains) => {
  const { telemetry } = auditAndTelemetry(server);
  const { auditLogRecorderService } = domains.auditLog;
  const { projectsService } = domains.projects;
  const { projectRoleService } = domains.projectManagement;
  await server.register(registerDeprecatedProjectRoleV2Router, {
    prefix: "/workspace",
    projectRoleService,
    projectsService,
    auditLogRecorderService,
    telemetry
  });
};
