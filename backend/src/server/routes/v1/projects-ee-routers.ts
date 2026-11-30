import type { FastifyRequest } from "fastify";

import {
  ProjectsEeAuditEvent,
  ProjectsEeTelemetryEvent,
  registerDeprecatedProjectRoleRouter,
  registerDeprecatedProjectRoleV2Router,
  registerProjectKmsRouter,
  registerProjectPermissionsRouter,
  registerProjectRoleRouter,
  registerProjectTemplateRouter,
  registerUserProjectPrivilegeRouter,
  TDomains,
  TProjectsEeAuditLog,
  TProjectsEeTelemetry
} from "@app/domains/domains";
import { registerIdentityProjectAdditionalPrivilegeRouter } from "@app/ee/routes/v1/identity-project-additional-privilege-router";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { PostHogEventTypes, TPostHogEvent } from "@app/services/telemetry/telemetry-types";

const PROJECTS_EE_AUDIT_EVENTS: Record<ProjectsEeAuditEvent, EventType> = {
  [ProjectsEeAuditEvent.UpdateProjectKms]: EventType.UPDATE_PROJECT_KMS,
  [ProjectsEeAuditEvent.GetProjectKmsBackup]: EventType.GET_PROJECT_KMS_BACKUP,
  [ProjectsEeAuditEvent.LoadProjectKmsBackup]: EventType.LOAD_PROJECT_KMS_BACKUP,
  [ProjectsEeAuditEvent.GetProjectTemplates]: EventType.GET_PROJECT_TEMPLATES,
  [ProjectsEeAuditEvent.GetProjectTemplate]: EventType.GET_PROJECT_TEMPLATE,
  [ProjectsEeAuditEvent.CreateProjectTemplate]: EventType.CREATE_PROJECT_TEMPLATE,
  [ProjectsEeAuditEvent.UpdateProjectTemplate]: EventType.UPDATE_PROJECT_TEMPLATE,
  [ProjectsEeAuditEvent.DeleteProjectTemplate]: EventType.DELETE_PROJECT_TEMPLATE,
  [ProjectsEeAuditEvent.CreateProjectRole]: EventType.CREATE_PROJECT_ROLE,
  [ProjectsEeAuditEvent.UpdateProjectRole]: EventType.UPDATE_PROJECT_ROLE,
  [ProjectsEeAuditEvent.DeleteProjectRole]: EventType.DELETE_PROJECT_ROLE
};

const PROJECTS_EE_TELEMETRY_EVENTS: Record<ProjectsEeTelemetryEvent, PostHogEventTypes> = {
  [ProjectsEeTelemetryEvent.ProjectTemplateCreated]: PostHogEventTypes.ProjectTemplateCreated,
  [ProjectsEeTelemetryEvent.ProjectTemplateUpdated]: PostHogEventTypes.ProjectTemplateUpdated,
  [ProjectsEeTelemetryEvent.ProjectTemplateDeleted]: PostHogEventTypes.ProjectTemplateDeleted,
  [ProjectsEeTelemetryEvent.CustomRoleCreated]: PostHogEventTypes.CustomRoleCreated,
  [ProjectsEeTelemetryEvent.CustomRoleUpdated]: PostHogEventTypes.CustomRoleUpdated,
  [ProjectsEeTelemetryEvent.CustomRoleDeleted]: PostHogEventTypes.CustomRoleDeleted
};

const auditAndTelemetry = (server: FastifyZodProvider) => {
  const auditLog: TProjectsEeAuditLog = {
    record: (req: FastifyRequest, { type, metadata, projectId, orgId }) =>
      server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        ...(projectId ? { projectId } : { orgId: req.actor.orgId }),
        ...(orgId && { orgId }),
        event: { type: PROJECTS_EE_AUDIT_EVENTS[type], metadata }
      } as Parameters<typeof server.services.auditLog.createAuditLog>[0])
  };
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
  return { auditLog, telemetry };
};

// Mounts Projects' EE routers under /api/v1, mapping their audit and telemetry events onto the catalogs.
export const registerProjectsEeRouters = async (server: FastifyZodProvider, domains: TDomains) => {
  const { auditLog, telemetry } = auditAndTelemetry(server);
  const { projectsService } = domains.projects;
  const { projectRoleService } = domains.projectManagement;
  await server.register(registerProjectRoleRouter, {
    prefix: "/projects",
    projectRoleService,
    projectsService,
    auditLog,
    telemetry
  });
  await server.register(registerDeprecatedProjectRoleRouter, {
    prefix: "/workspace",
    projectRoleService,
    projectsService,
    auditLog,
    telemetry
  });

  await server.register(registerProjectPermissionsRouter, {
    prefix: "/projects",
    projectPermissionsService: domains.projectManagementEe.projectPermissionsService
  });
  await server.register(registerProjectKmsRouter, {
    prefix: "/projects",
    projectEncryptionService: domains.projectManagementEe.projectEncryptionService,
    auditLog
  });
  await server.register(registerProjectTemplateRouter, {
    prefix: "/project-templates",
    projectTemplateService: domains.projectManagementEe.projectTemplateService,
    auditLog,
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
  const { auditLog, telemetry } = auditAndTelemetry(server);
  const { projectsService } = domains.projects;
  const { projectRoleService } = domains.projectManagement;
  await server.register(registerDeprecatedProjectRoleV2Router, {
    prefix: "/workspace",
    projectRoleService,
    projectsService,
    auditLog,
    telemetry
  });
};
